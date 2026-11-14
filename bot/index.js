import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Collection, Events, GatewayIntentBits } from 'discord.js';
import { openDatabase } from '../data/database.js';
import { loadEnvFile } from '../core/env.js';
import { isTemporaryVoiceChannel, loadDiscordConfig } from '../core/discord-voice.js';
import { cacheDiscordName, discordDisplayName, syncDiscordNames } from '../core/discord-names.js';
import { reseedUnplayedRatings } from '../core/player-service.js';
import { commands, modalHandlers, resolveComponentHandler } from './commands/index.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Delete only an empty UniteX temporary VC in the configured category. */
export async function cleanupTemporaryVoiceChannel(channel, categoryId, logger = console) {
  if (!isTemporaryVoiceChannel(channel, categoryId) || channel.members?.size !== 0) {
    return false;
  }
  try {
    await channel.delete('UniteXの一時VCが空になったため削除');
    return true;
  } catch (error) {
    // A concurrent cleanup or manual deletion is already the desired state.
    if (Number(error?.status ?? error?.statusCode) === 404 || Number(error?.code) === 10003) {
      return true;
    }
    logger.error('[bot] temporary voice cleanup failed:', error.message);
    return false;
  }
}

export async function main() {
  loadEnvFile();
  const token = process.env.DISCORD_TOKEN;
  if (!token) {
    console.error(
      '[bot] DISCORD_TOKEN が未設定です。プロジェクト直下の .env に DISCORD_TOKEN=... を記載してください。'
    );
    console.error('[bot] コマンドの初回登録は `npm run deploy:commands` (DISCORD_CLIENT_ID 必須)。');
    process.exit(1);
  }

  const discordConfig = loadDiscordConfig();

  const dbPath = process.env.UNITEX_DB_PATH ?? path.join(ROOT, 'data', 'unitex.sqlite3');
  const db = openDatabase(dbPath);
  reseedUnplayedRatings(db);
  console.log(`[bot] database: ${dbPath}`);

  /** Shared context injected into every command handler. */
  const ctx = {
    db,
    linkStore: new Map(),
  };

  // Periodic cleanup of expired component states.
  setInterval(() => {
    const now = Date.now();
    for (const [token, value] of ctx.linkStore) {
      if (value.expiresAt < now) ctx.linkStore.delete(token);
    }
  }, 60 * 1000).unref();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });
  client.commands = new Collection();
  for (const command of commands) {
    client.commands.set(command.data.name, command);
  }

  client.once(Events.ClientReady, (ready) => {
    console.log(`[bot] logged in as ${ready.user.tag}`);
    const guild = ready.guilds.cache.get(discordConfig.guildId);
    if (!guild) {
      console.error(`[bot] configured guild not found: ${discordConfig.guildId}`);
    } else {
      syncDiscordNames(db, guild)
        .then((updated) => console.log(`[bot] Discord名を同期しました: ${updated}人`))
        .catch((error) => console.error('[bot] Discord名の同期に失敗しました:', error.message));
    }
  });

  client.on(Events.GuildMemberUpdate, (_oldMember, member) => {
    if (member.guild.id !== discordConfig.guildId) return;
    cacheDiscordName(db, member.id, discordDisplayName(member));
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    if (!oldState.channelId || oldState.channelId === newState.channelId) return;
    const channel =
      oldState.channel ?? oldState.guild.channels.cache.get(oldState.channelId) ?? null;
    void cleanupTemporaryVoiceChannel(channel, discordConfig.temporaryVoiceCategoryId);
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        const command = client.commands.get(interaction.commandName);
        if (!command) return;
        await command.execute(interaction, ctx);
        return;
      }
      if (interaction.isButton()) {
        const match = resolveComponentHandler(interaction.customId);
        if (!match) return;
        const [prefix, handler] = match;
        const token = interaction.customId.slice(prefix.length).replace(/^:/, '');
        await handler(interaction, ctx, token);
        return;
      }
      if (interaction.isModalSubmit()) {
        const match = resolveComponentHandler(interaction.customId, modalHandlers);
        if (!match) return;
        await match[1](interaction, ctx);
      }
    } catch (error) {
      console.error('[bot] interaction error:', error);
      const payload = { content: '内部エラーが発生しました。ログを確認してください。', ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  await client.login(token);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error('[bot] fatal:', error);
    process.exit(1);
  });
}
