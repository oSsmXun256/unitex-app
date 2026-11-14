import { SlashCommandBuilder } from 'discord.js';
import { externalStatsSampleCount } from '../../core/external-stats.js';
import { findPlayerByDiscordId, getDisplayProfile } from '../../core/player-service.js';
import { buildStatsEmbed } from '../interactions/embeds.js';

export const data = new SlashCommandBuilder()
  .setName('stats')
  .setDescription('連携済みの自分のUNITEスタッツとUniteX Rateを表示します');

export async function execute(interaction, ctx) {
  const player = findPlayerByDiscordId(ctx.db, interaction.user.id);
  if (!player) {
    await interaction.reply({
      content: 'アカウントがまだ連携されていません。サーバーの /連携パネル から連携してください。',
      ephemeral: true,
    });
    return;
  }
  const profile = getDisplayProfile(ctx.db, player);
  await interaction.reply({
    embeds: [buildStatsEmbed(profile, { sampleCount: externalStatsSampleCount(ctx.db, player.id) })],
  });
}
