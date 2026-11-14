import { randomBytes } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { findPlayerCandidates } from '../../core/external-stats.js';
import { cacheDiscordName, discordDisplayName } from '../../core/discord-names.js';
import { getDisplayProfile, linkDiscordUser } from '../../core/player-service.js';

export const LINK_PANEL_OPEN_ID = 'link-panel:open';
export const LINK_PANEL_MODAL_ID = 'link-panel:modal';
export const LINK_PANEL_CONFIRM_PREFIX = 'link-panel:confirm';
export const LINK_PANEL_CANCEL_PREFIX = 'link-panel:cancel';
const LINK_TTL_MS = 10 * 60 * 1000;

export const data = new SlashCommandBuilder()
  .setName('連携パネル')
  .setDescription('UNITE名とDiscordアカウントを連携するパネルを設置します')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

function panelEmbed() {
  return new EmbedBuilder()
    .setColor(0x2563eb)
    .setTitle('UniteX プレイヤー連携')
    .setDescription('下の「連携する」ボタンからUNITE名を入力し、あなたのDiscordアカウントと連携してください。');
}

function panelRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(LINK_PANEL_OPEN_ID).setLabel('連携する').setStyle(ButtonStyle.Primary)
  );
}

export async function execute(interaction) {
  try {
    if (!interaction.channel?.send) throw new Error('このチャンネルには連携パネルを投稿できません');
    await interaction.channel.send({ embeds: [panelEmbed()], components: [panelRow()] });
  } catch (error) {
    await interaction.reply({ content: `連携パネルを投稿できませんでした: ${error.message}`, ephemeral: true });
    return;
  }
  await interaction.reply({ content: '連携パネルを設置しました。', ephemeral: true });
}

export async function showLinkModal(interaction) {
  const input = new TextInputBuilder()
    .setCustomId('unite-name')
    .setLabel('UNITE名')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(50);
  const modal = new ModalBuilder()
    .setCustomId(LINK_PANEL_MODAL_ID)
    .setTitle('UNITE名で連携')
    .addComponents(new ActionRowBuilder().addComponents(input));
  await interaction.showModal(modal);
}

function exactNameCandidates(db, name) {
  return findPlayerCandidates(db, { name })
    .filter((candidate) => candidate.matchTypes.includes('exact-name'));
}

function confirmationEmbed(profile) {
  const { identity, externalStats } = profile;
  return new EmbedBuilder()
    .setColor(0x64748b)
    .setTitle('連携確認')
    .setDescription(`「${identity.uniteName}」をこのDiscordアカウントに連携しますか？`)
    .addFields(
      { name: 'Player ID', value: String(identity.id), inline: true },
      { name: 'UID', value: identity.uid ? String(identity.uid) : '-', inline: true },
      { name: '最新外部スタッツ', value: externalStats ? `${externalStats.rank ?? '-'} / ${externalStats.rating ?? '-'}` : '未登録' }
    );
}

function confirmationRow(token) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LINK_PANEL_CONFIRM_PREFIX}:${token}`)
      .setLabel('連携')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${LINK_PANEL_CANCEL_PREFIX}:${token}`)
      .setLabel('キャンセル')
      .setStyle(ButtonStyle.Secondary)
  );
}

function newToken(store) {
  let token;
  do {
    token = randomBytes(8).toString('base64url');
  } while (store.has(token));
  return token;
}

export async function handleLinkModal(interaction, ctx) {
  const name = interaction.fields?.getTextInputValue('unite-name')?.trim() ?? '';
  const exact = exactNameCandidates(ctx.db, name);
  if (exact.length === 0) {
    await interaction.reply({ content: `「${name}」というUNITE名の登録が見つかりません。`, ephemeral: true });
    return;
  }
  if (exact.length > 1) {
    await interaction.reply({
      content: `「${name}」は複数の登録に一致しました。より完全な名前を入力してください。`,
      ephemeral: true,
    });
    return;
  }

  const player = exact[0];
  const profile = getDisplayProfile(ctx.db, player.id);
  const store = ctx.linkStore;
  const token = newToken(store);
  store.set(token, {
    requesterUserId: String(interaction.user.id),
    playerId: player.id,
    expiresAt: Date.now() + LINK_TTL_MS,
    phase: 'ready',
  });
  await interaction.reply({
    embeds: [confirmationEmbed(profile)],
    components: [confirmationRow(token)],
    ephemeral: true,
  });
}

function validRecord(interaction, ctx, token) {
  const store = ctx.linkStore;
  const record = store.get(token);
  if (!record || record.expiresAt <= Date.now()) {
    store.delete(token);
    return { store, record: null, message: 'この連携確認の有効期限が切れています。もう一度パネルからお試しください。' };
  }
  if (String(interaction.user?.id) !== record.requesterUserId) {
    return { store, record: null, message: 'この連携確認ボタンは実行者本人のみ使用できます。' };
  }
  if (record.phase === 'inFlight') {
    return { store, record: null, message: '連携処理中です。完了までお待ちください。' };
  }
  return { store, record, message: null };
}

async function updateConfirmation(interaction, content) {
  await interaction.update({ content, embeds: [], components: [] });
}

export async function handleLinkConfirm(interaction, ctx, token) {
  const { store, record, message } = validRecord(interaction, ctx, token);
  if (!record) {
    await interaction.reply({ content: message, ephemeral: true });
    return;
  }
  // Synchronous check-and-set before the first await makes a double click
  // observe the same in-flight record in Node's single event loop.
  record.phase = 'inFlight';
  try {
    const updated = linkDiscordUser(ctx.db, record.playerId, interaction.user.id);
    cacheDiscordName(
      ctx.db,
      interaction.user.id,
      discordDisplayName(interaction.member) ?? discordDisplayName(interaction.user)
    );
    await updateConfirmation(interaction, `${updated.unite_name} をこのDiscordアカウントに連携しました。`);
    store.delete(token);
  } catch (error) {
    const current = store.get(token);
    if (current === record) current.phase = 'ready';
    await interaction.reply({ content: error.message, ephemeral: true });
  }
}

export async function handleLinkCancel(interaction, ctx, token) {
  const { store, record, message } = validRecord(interaction, ctx, token);
  if (!record) {
    await interaction.reply({ content: message, ephemeral: true });
    return;
  }
  store.delete(token);
  await updateConfirmation(interaction, '連携をキャンセルしました。');
}
