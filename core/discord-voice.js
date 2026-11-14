import fs from 'node:fs';
import path from 'node:path';
import { REST, Routes } from 'discord.js';
import { loadEnvFile, PROJECT_ROOT } from './env.js';

const SNOWFLAKE = /^\d{17,20}$/;
const CONFIG_KEYS = Object.freeze(['guildId', 'lobbyVoiceChannelId', 'temporaryVoiceCategoryId']);
export const DISCORD_CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');
export const TEMPORARY_VOICE_PREFIX = 'unitex-match-';

function configError(message) {
  const error = new Error(message);
  error.status = 503;
  return error;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate the tracked config.json Discord section without coercing JSON types. */
export function validateDiscordConfigDocument(document) {
  if (!isObject(document) || !isObject(document.discord)) {
    throw configError('config.jsonのdiscord設定がありません');
  }
  const rootKeys = Object.keys(document);
  if (rootKeys.some((key) => key !== 'discord')) {
    throw configError('config.jsonに未対応の設定があります');
  }
  const discord = document.discord;
  const unknown = Object.keys(discord).find((key) => !CONFIG_KEYS.includes(key));
  if (unknown) throw configError(`config.jsonのdiscord.${unknown}は未対応です`);
  const missing = CONFIG_KEYS.filter((key) => !Object.prototype.hasOwnProperty.call(discord, key));
  if (missing.length > 0) {
    throw configError(`config.jsonのDiscord設定が不足しています: ${missing.join(', ')}`);
  }
  const invalid = CONFIG_KEYS.filter(
    (key) => typeof discord[key] !== 'string' || !SNOWFLAKE.test(discord[key].trim())
  );
  if (invalid.length > 0) {
    throw configError(`config.jsonのDiscord ID形式が不正です: ${invalid.join(', ')}`);
  }
  const values = Object.fromEntries(CONFIG_KEYS.map((key) => [key, discord[key].trim()]));
  if (values.lobbyVoiceChannelId === values.temporaryVoiceCategoryId) {
    throw configError('Lobby VCと一時VCカテゴリーIDは異なる必要があります');
  }
  return values;
}

/** Read and validate the tracked root config.json. */
export function loadDiscordConfig(configPath = DISCORD_CONFIG_PATH) {
  let document;
  try {
    document = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw configError(
      error?.code === 'ENOENT'
        ? `Discord設定ファイルが見つかりません: ${configPath}`
        : `config.jsonを読み込めません: ${error.message}`
    );
  }
  return validateDiscordConfigDocument(document);
}

/** Validate the secret token from .env and tracked Discord IDs from config.json. */
export function parseDiscordVoiceConfig(source = process.env, configDocument = null) {
  const token = typeof source?.DISCORD_TOKEN === 'string' ? source.DISCORD_TOKEN.trim() : '';
  if (!token) throw configError('Discord VC設定が不足しています: DISCORD_TOKEN');
  const discord = configDocument
    ? validateDiscordConfigDocument(configDocument)
    : loadDiscordConfig();
  return {
    token,
    guildId: discord.guildId,
    lobbyChannelId: discord.lobbyVoiceChannelId,
    temporaryVoiceCategoryId: discord.temporaryVoiceCategoryId,
  };
}

/** Convert Discord/REST failures to a safe message that never contains a token. */
export function sanitizeDiscordError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  if (status === 403) return 'DiscordのMove Members権限がありません';
  if (status === 404) return 'Discordのメンバーまたはボイスチャンネルが見つかりません';
  if (status === 429) return 'Discord APIのレート制限に達しました';
  if (status >= 400 && status < 500) return `Discord APIが要求を拒否しました (HTTP ${status})`;
  if (status >= 500) return `Discord APIが一時的に利用できません (HTTP ${status})`;
  return 'Discord APIへの接続に失敗しました';
}

function channelName(name) {
  const suffix = String(name ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9 _-]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 90);
  return `${TEMPORARY_VOICE_PREFIX}${suffix || 'team'}`.slice(0, 100);
}

/** True only for voice channels created by this feature in the configured category. */
export function isTemporaryVoiceChannel(channel, categoryId) {
  const voice = channel?.type === 2 || channel?.isVoiceBased?.() === true;
  return (
    voice &&
    typeof categoryId === 'string' &&
    channel?.parentId === categoryId &&
    typeof channel?.name === 'string' &&
    channel.name.startsWith(TEMPORARY_VOICE_PREFIX)
  );
}

/**
 * REST-backed dynamic voice mover. The token, guild, lobby and category stay
 * in this closure; callers can only request channels created under the
 * configured temporary category.
 */
export function createDiscordVoiceMover(source = process.env, restClient = null, configDocument = null) {
  loadEnvFile();
  const config = parseDiscordVoiceConfig(source, configDocument);
  const rest = restClient ?? new REST().setToken(config.token);

  return {
    guildId: config.guildId,
    lobbyChannelId: config.lobbyChannelId,
    temporaryVoiceCategoryId: config.temporaryVoiceCategoryId,
    async createTeamChannel(name) {
      return rest.post(Routes.guildChannels(config.guildId), {
        body: {
          name: channelName(name),
          type: 2,
          parent_id: config.temporaryVoiceCategoryId,
        },
      });
    },
    async getVoiceState(discordUserId) {
      try {
        return await rest.get(Routes.guildVoiceState(config.guildId, discordUserId));
      } catch (error) {
        if (Number(error?.status ?? error?.statusCode) === 404) return null;
        throw error;
      }
    },
    async moveMember(discordUserId, channelId) {
      if (!SNOWFLAKE.test(String(channelId ?? ''))) {
        throw new Error('移動先ボイスチャンネルが不正です');
      }
      return rest.patch(Routes.guildMember(config.guildId, discordUserId), {
        body: { channel_id: channelId },
      });
    },
    async deleteChannel(channelId) {
      if (!SNOWFLAKE.test(String(channelId ?? ''))) {
        throw new Error('削除対象ボイスチャンネルが不正です');
      }
      return rest.delete(Routes.channel(channelId));
    },
  };
}
