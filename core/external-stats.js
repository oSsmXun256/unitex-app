/**
 * External stats storage: append-only observation history.
 * OCR inputs are never hard-overwritten; every registration adds a row with
 * observed_at so past values, deltas and per-season views stay available.
 */
import { canonicalName } from './models.js';

export const STAT_SOURCES = Object.freeze([
  'ocr',
  'manual',
  'json-import',
  'csv-import',
  'discord',
]);

function nowIso() {
  return new Date().toISOString();
}

/** JSON.stringify that never throws; returns null on failure. */
function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/** Return the active season, creating a default one on first use. */
export function getActiveSeason(db) {
  const row = db.prepare('SELECT * FROM seasons WHERE is_active = 1 ORDER BY id LIMIT 1').get();
  if (row) return row;
  db.prepare(
    "INSERT INTO seasons (name, is_active, started_at) VALUES ('Default', 1, ?)"
  ).run(nowIso());
  return db.prepare('SELECT * FROM seasons WHERE is_active = 1 ORDER BY id LIMIT 1').get();
}

/**
 * Switch the active season. At most one season is active at a time
 * (enforced by idx_seasons_single_active); the switch is atomic so a
 * failure never leaves zero or two active seasons behind.
 * UniteX MMR rows are NOT moved or reset: the global rating persists and
 * new rating rows simply record the new season as provenance.
 */
export function setActiveSeason(db, seasonId) {
  const id = Number(seasonId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('seasonId は正整数で指定してください');
  const target = db.prepare('SELECT * FROM seasons WHERE id = ?').get(id);
  if (!target) throw new Error(`season が見つかりません(id=${seasonId})`);
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE seasons SET is_active = 0 WHERE is_active = 1').run();
    db.prepare('UPDATE seasons SET is_active = 1 WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return db.prepare('SELECT * FROM seasons WHERE id = ?').get(id);
}

/**
 * One OCR/API snapshot of a player's profile stats (all optional).
 * `rankPoints` is the Master/Legend RP value; the legacy `rating` column is
 * kept in sync (= rankPoints) so statsDelta and bot display keep working.
 * `fingerprint` identifies the source snapshot (e.g. screenshot hash) and is
 * used by callers to skip duplicate registrations of the same capture.
 * @typedef {Object} ExternalStatsInput
 * @property {string} [source]
 * @property {string} [observedAt]
 * @property {number} [seasonId]
 * @property {unknown} [rawPayload] JSON-serializable raw source payload
 * @property {string} [fingerprint]
 * @property {string|null} [rank]
 * @property {string|number} [rankClass]
 * @property {number} [rankPoints]
 * @property {number} [rating] legacy alias for rankPoints (fallback)
 * @property {string} [peakRank] all-time peak rank
 * @property {number} [peakRankClass]
 * @property {number} [peakRankPoints]
 * @property {number} [winRate]
 * @property {number} [battles]
 * @property {number} [mvpRate]
 * @property {number} [wins]
 * @property {number} [losses]
 * @property {number} [mvps]
 * @property {number} [knockouts]
 * @property {number} [score]
 * @property {number} [streakCurrent]
 * @property {number} [streakLoss]
 * @property {number} [streakBest]
 * @property {string} [guild]
 * @property {string} [favoritePokemon]
 * @property {Array<Object>} [matchHistory] stored as JSON in match_history_json
 */

/**
 * Record one observation of external stats for a player.
 * Accepts either the extended {@link ExternalStatsInput} object or the legacy
 * shape `{ rank, rating, winRate, battles }`; legacy options (`source`,
 * `observedAt`, `seasonId`, `raw`) keep working via the 4th parameter.
 * Returns the inserted row id (needed to link pokemon rows).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} playerId
 * @param {ExternalStatsInput} stats
 * @param {{ source?: string, observedAt?: string, seasonId?: number|null, raw?: unknown }} [options]
 * @returns {number|bigint} inserted external_stats id
 */
export function recordExternalStats(db, playerId, stats = {}, options = {}) {
  const sourceInput = options.source ?? stats.source;
  const source = STAT_SOURCES.includes(sourceInput) ? sourceInput : 'manual';
  const observedAt = options.observedAt ?? stats.observedAt ?? nowIso();
  const seasonId = options.seasonId ?? stats.seasonId ?? getActiveSeason(db).id;
  const rawPayload =
    options.raw !== undefined ? options.raw : stats.rawPayload !== undefined ? stats.rawPayload : null;
  // Legacy `rating` stays populated with the RP value for backward compat.
  const rankPoints = stats.rankPoints ?? stats.rating ?? null;
  const matchHistory =
    stats.matchHistory === null || stats.matchHistory === undefined
      ? null
      : safeJsonStringify(stats.matchHistory);
  const result = db
    .prepare(
      `INSERT INTO external_stats
        (player_id, season_id, rank, rating, win_rate, battles,
         rank_class, rank_points, peak_rank, peak_rank_class, peak_rank_points,
         mvp_rate, wins, losses, mvps, knockouts, score,
         streak_current, streak_loss, streak_best, guild, favorite_pokemon,
         source_fingerprint, match_history_json, observed_at, source, raw_payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      playerId,
      seasonId,
      stats.rank ?? null,
      rankPoints,
      stats.winRate ?? null,
      stats.battles ?? null,
      stats.rankClass ?? null,
      rankPoints,
      stats.peakRank ?? null,
      stats.peakRankClass ?? null,
      stats.peakRankPoints ?? null,
      stats.mvpRate ?? null,
      stats.wins ?? null,
      stats.losses ?? null,
      stats.mvps ?? null,
      stats.knockouts ?? null,
      stats.score ?? null,
      stats.streakCurrent ?? null,
      stats.streakLoss ?? null,
      stats.streakBest ?? null,
      stats.guild ?? null,
      stats.favoritePokemon ?? null,
      stats.fingerprint ?? null,
      matchHistory,
      observedAt,
      source,
      rawPayload === undefined || rawPayload === null ? null : safeJsonStringify(rawPayload),
      nowIso()
    );
  return result.lastInsertRowid;
}

/**
 * Bulk-insert the per-Pokemon rows captured on the same snapshot as an
 * external_stats observation. Runs inside the caller's transaction when one
 * is active (registerPlayers); standalone callers get autocommit per statement.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number|bigint} externalStatsId
 * @param {Array<{slot: number, pokemonName?: string, name?: string, games?: number|null, winRate?: number|null}>} rows
 * @returns {number} number of inserted rows
 */
export function insertExternalPokemonStats(db, externalStatsId, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return 0;
  const statement = db.prepare(
    `INSERT INTO external_pokemon_stats (external_stats_id, slot, pokemon_name, games, win_rate)
     VALUES (?, ?, ?, ?, ?)`
  );
  let inserted = 0;
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    statement.run(
      externalStatsId,
      row.slot ?? null,
      row.pokemonName ?? row.name ?? null,
      row.games ?? null,
      row.winRate ?? null
    );
    inserted += 1;
  }
  return inserted;
}

/** Season Pokemon rows linked to one external_stats snapshot, ordered by slot. */
export function externalPokemonStatsForStatsId(db, id) {
  return db
    .prepare(
      'SELECT * FROM external_pokemon_stats WHERE external_stats_id = ? ORDER BY slot ASC, id ASC'
    )
    .all(id);
}

/** Latest observation's source fingerprint for a player (null when none/unset). */
export function latestExternalStatsFingerprint(db, playerId) {
  const row = db
    .prepare(
      'SELECT source_fingerprint FROM external_stats WHERE player_id = ? ORDER BY observed_at DESC, id DESC LIMIT 1'
    )
    .get(playerId);
  return row?.source_fingerprint ?? null;
}

/**
 * True when ANY observation of the player already carries this fingerprint.
 * Uses idx_external_stats_fingerprint; dedupe must not be limited to the
 * latest row or resubmitting an older screenshot appends a duplicate.
 */
export function hasExternalStatsFingerprint(db, playerId, fingerprint) {
  if (fingerprint === null || fingerprint === undefined) return false;
  return Boolean(
    db
      .prepare(
        'SELECT 1 FROM external_stats WHERE player_id = ? AND source_fingerprint = ? LIMIT 1'
      )
      .get(playerId, fingerprint)
  );
}

/** Latest observation for a player (null when none). */
export function latestExternalStats(db, playerId) {
  return (
    db
      .prepare('SELECT * FROM external_stats WHERE player_id = ? ORDER BY observed_at DESC, id DESC LIMIT 1')
      .get(playerId) ?? null
  );
}

/** Correct the editable fields on the latest observation without adding a sample. */
export function updateLatestExternalStats(db, playerId, stats) {
  const latest = latestExternalStats(db, playerId);
  if (!latest) return null;
  const rankPoints = stats.rankPoints ?? null;
  db.prepare(
    `UPDATE external_stats SET
       rank = ?, rating = ?, rank_class = ?, rank_points = ?,
       peak_rank = ?, peak_rank_class = ?, peak_rank_points = ?,
       win_rate = ?, battles = ?, mvp_rate = ?, wins = ?, losses = ?,
       mvps = ?, knockouts = ?, score = ?, streak_current = ?, streak_loss = ?,
       streak_best = ?, guild = ?, favorite_pokemon = ?
     WHERE id = ?`
  ).run(
    stats.rank ?? null,
    rankPoints,
    stats.rankClass ?? null,
    rankPoints,
    stats.peakRank ?? null,
    stats.peakRankClass ?? null,
    stats.peakRankPoints ?? null,
    stats.winRate ?? null,
    stats.battles ?? null,
    stats.mvpRate ?? null,
    stats.wins ?? null,
    stats.losses ?? null,
    stats.mvps ?? null,
    stats.knockouts ?? null,
    stats.score ?? null,
    stats.streakCurrent ?? null,
    stats.streakLoss ?? null,
    stats.streakBest ?? null,
    stats.guild ?? null,
    stats.favoritePokemon ?? null,
    latest.id
  );
  return latestExternalStats(db, playerId);
}

/** Full observation history, oldest first. */
export function externalStatsHistory(db, playerId) {
  return db
    .prepare('SELECT * FROM external_stats WHERE player_id = ? ORDER BY observed_at ASC, id ASC')
    .all(playerId);
}

/** Number of append-only external-stat observations recorded for a player. */
export function externalStatsSampleCount(db, playerId) {
  return Number(
    db.prepare('SELECT COUNT(*) AS count FROM external_stats WHERE player_id = ?').get(playerId)?.count ?? 0
  );
}

/** Delta between the two most recent observations (null fields skipped). */
export function statsDelta(history) {
  if (!Array.isArray(history) || history.length < 2) return null;
  const prev = history[history.length - 2];
  const curr = history[history.length - 1];
  const delta = {};
  for (const key of ['rating', 'win_rate', 'battles']) {
    if (typeof prev[key] === 'number' && typeof curr[key] === 'number') {
      delta[key] = Number((curr[key] - prev[key]).toFixed(3));
    }
  }
  return { from: prev.observed_at, to: curr.observed_at, ...delta };
}

/**
 * Find existing players that likely match the entry, ordered by confidence.
 * Matching keys: Discord ID > UID > exact normalized UNITE name > fuzzy name.
 */
export function findPlayerCandidates(db, entry = {}) {
  const candidates = [];
  const push = (player, matchType) => {
    if (!player) return;
    if (candidates.some((c) => c.id === player.id)) {
      const found = candidates.find((c) => c.id === player.id);
      found.matchTypes.push(matchType);
      return;
    }
    candidates.push({ ...player, matchTypes: [matchType] });
  };

  if (entry.discordUserId) {
    push(
      db.prepare('SELECT * FROM players WHERE discord_user_id = ?').get(entry.discordUserId),
      'discord-id'
    );
  }
  if (entry.uid) {
    push(db.prepare('SELECT * FROM players WHERE uid = ?').get(entry.uid), 'uid');
  }
  if (entry.name) {
    const normalized = canonicalName(entry.name);
    for (const row of db
      .prepare('SELECT * FROM players WHERE unite_name_normalized = ? ORDER BY id ASC')
      .all(normalized)) {
      push(row, 'exact-name');
    }
    const like = `%${normalized.replace(/[%_]/g, (ch) => `\\${ch}`)}%`;
    for (const row of db
      .prepare(
        `SELECT * FROM players WHERE unite_name_normalized LIKE ? ESCAPE '\\' ORDER BY unite_name_normalized LIMIT 10`
      )
      .all(like)) {
      push(row, 'fuzzy-name');
    }
  }
  return candidates;
}
