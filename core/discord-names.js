import { findPlayerByDiscordId } from './player-service.js';

function nowIso() {
  return new Date().toISOString();
}

/** Return the name shown for a Discord member, preferring the server display name. */
export function discordDisplayName(member) {
  const name = member?.displayName ?? member?.user?.displayName ?? member?.user?.username;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/** Cache a name resolved by the Discord bot for the linked player. */
export function cacheDiscordName(db, discordUserId, name) {
  const player = findPlayerByDiscordId(db, discordUserId);
  if (!player) return false;
  const discordName = typeof name === 'string' && name.trim() ? name.trim() : null;
  if (player.discord_name === discordName) return false;
  db.prepare('UPDATE players SET discord_name = ?, updated_at = ? WHERE id = ?').run(
    discordName,
    nowIso(),
    player.id
  );
  return true;
}

/** Resolve all linked players through the bot's guild member API and cache their names. */
export async function syncDiscordNames(db, guild, logger = console) {
  if (!guild?.members || typeof guild.members.fetch !== 'function') {
    throw new Error('Discord guild member APIが利用できません');
  }
  const players = db
    .prepare('SELECT discord_user_id FROM players WHERE discord_user_id IS NOT NULL')
    .all();
  let updated = 0;
  for (const player of players) {
    try {
      const member = await guild.members.fetch(player.discord_user_id);
      if (cacheDiscordName(db, player.discord_user_id, discordDisplayName(member))) updated += 1;
    } catch (error) {
      logger.warn?.(`[bot] Discord名を取得できませんでした (${player.discord_user_id}): ${error.message}`);
    }
  }
  return updated;
}
