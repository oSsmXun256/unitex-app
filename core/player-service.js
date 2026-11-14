/**
 * Player service: the single entry point used by both the web app and the
 * Discord bot to create/find players, record stats and manage ratings.
 * No SQL outside data/ + this layer.
 */
import { canonicalName } from './models.js';
import { computeInitialRating } from './initial-rating.js';
import { rankScore } from './rank-model.js';
import {
  RATING_CONFIG,
  confidenceLabel,
  createInitialRating,
  displayRate,
} from './rating.js';
import {
  externalPokemonStatsForStatsId,
  findPlayerCandidates,
  getActiveSeason,
  hasExternalStatsFingerprint,
  insertExternalPokemonStats,
  latestExternalStats,
  recordExternalStats,
  updateLatestExternalStats,
} from './external-stats.js';

function nowIso() {
  return new Date().toISOString();
}

function peakFields(rank, rankClass, rankPoints) {
  if (!rank) return null;
  const score = rankScore(rank, rankClass, rankPoints);
  return score === null ? null : { rank, rankClass, rankPoints, score };
}

/** Keep the greatest known peak for append-only ingestion; current rank is itself a peak candidate. */
function withKnownPeak(entry, previous) {
  const candidates = [
    peakFields(entry.rank, entry.rankClass, entry.rankPoints),
    peakFields(entry.peakRank, entry.peakRankClass, entry.peakRankPoints),
    peakFields(previous?.peak_rank, previous?.peak_rank_class, previous?.peak_rank_points),
  ].filter(Boolean);
  if (candidates.length === 0) return entry;
  const peak = candidates.reduce((best, candidate) =>
    candidate.score > best.score ? candidate : best
  );
  return {
    ...entry,
    peakRank: peak.rank,
    peakRankClass: peak.rankClass,
    peakRankPoints: peak.rankPoints,
  };
}

/**
 * Recompute the creation-time seed while the player is still unplayed.
 * Only profile-seed rows are touched: explicit manual adjustments are never
 * overwritten here, even when their games are still 0.
 */
function reseedUnplayedRating(db, playerId, entry) {
  const rating = currentRating(db, playerId);
  if (!rating || rating.games !== 0 || rating.source !== 'profile-seed') return;
  const initial = computeInitialRating(entry);
  db.prepare('UPDATE player_ratings SET mu = ?, sigma = ? WHERE id = ?').run(
    initial.mu,
    Math.max(rating.sigma, initial.sigma),
    rating.id
  );
}

/** Bring existing zero-game ratings onto the latest profile formula after startup/migration. */
export function reseedUnplayedRatings(db) {
  const rows = db
    .prepare('SELECT DISTINCT player_id FROM player_ratings WHERE is_current = 1 AND games = 0')
    .all();
  let updated = 0;
  for (const { player_id: playerId } of rows) {
    const stats = latestExternalStats(db, playerId);
    if (!stats) continue;
    reseedUnplayedRating(db, playerId, {
      rank: stats.rank,
      rankClass: stats.rank_class,
      rankPoints: stats.rank_points,
      peakRank: stats.peak_rank,
      peakRankClass: stats.peak_rank_class,
      peakRankPoints: stats.peak_rank_points,
      winRate: stats.win_rate,
      battles: stats.battles,
    });
    updated += 1;
  }
  return updated;
}

export function createPlayer(db, { name, discordUserId = null, uid = null, mainRole = null }) {
  const ts = nowIso();
  const result = db
    .prepare(
      `INSERT INTO players (discord_user_id, uid, unite_name, unite_name_normalized, main_role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(discordUserId, uid, name, canonicalName(name), mainRole, ts, ts);
  return db.prepare('SELECT * FROM players WHERE id = ?').get(result.lastInsertRowid);
}

export function getPlayer(db, playerId) {
  return db.prepare('SELECT * FROM players WHERE id = ?').get(playerId) ?? null;
}

export function findPlayerByDiscordId(db, discordUserId) {
  if (!discordUserId) return null;
  return db.prepare('SELECT * FROM players WHERE discord_user_id = ?').get(String(discordUserId)) ?? null;
}

export function searchPlayersByName(db, query, limit = 20) {
  const normalized = canonicalName(query ?? '');
  if (!normalized) return [];
  return db
    .prepare(
      `SELECT * FROM players WHERE unite_name_normalized LIKE ? ESCAPE '\\' ORDER BY unite_name_normalized LIMIT ?`
    )
    .all(`%${normalized.replace(/[%_]/g, (ch) => `\\${ch}`)}%`, limit);
}

export function listPlayers(db) {
  return db.prepare('SELECT * FROM players ORDER BY unite_name_normalized').all();
}

export function updatePlayer(db, playerId, patch = {}) {
  const player = getPlayer(db, playerId);
  if (!player) throw new Error(`player not found: ${playerId}`);
  const discordUserId = 'discordUserId' in patch ? patch.discordUserId : player.discord_user_id;
  const next = {
    unite_name: patch.uniteName ?? player.unite_name,
    unite_name_normalized: canonicalName(patch.uniteName ?? player.unite_name),
    discord_user_id: discordUserId,
    discord_name: discordUserId === player.discord_user_id ? player.discord_name : null,
    uid: 'uid' in patch ? patch.uid : player.uid,
    main_role: patch.mainRole !== undefined ? patch.mainRole : player.main_role,
    updated_at: nowIso(),
  };
  db.prepare(
    `UPDATE players SET unite_name = ?, unite_name_normalized = ?, discord_user_id = ?, discord_name = ?, uid = ?, main_role = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    next.unite_name,
    next.unite_name_normalized,
    next.discord_user_id,
    next.discord_name,
    next.uid,
    next.main_role,
    next.updated_at,
    playerId
  );
  return getPlayer(db, playerId);
}

/** Apply an administrator correction to identity and the latest stats sample. */
export function editPlayerProfile(db, playerId, validatedResult) {
  if (!validatedResult?.ok) throw new Error('入力内容が不正です');
  const entry = validatedResult.data;
  const hasStats = [
    entry.rank,
    entry.rankClass,
    entry.rankPoints,
    entry.peakRank,
    entry.peakRankClass,
    entry.peakRankPoints,
    entry.winRate,
    entry.battles,
    entry.mvpRate,
    entry.wins,
    entry.losses,
    entry.mvps,
    entry.knockouts,
    entry.score,
    entry.streakCurrent,
    entry.streakLoss,
    entry.streakBest,
    entry.guild,
    entry.favoritePokemon,
  ].some((value) => value !== null && value !== undefined);

  db.exec('BEGIN');
  try {
    const identityCollision = findPlayerCandidates(db, entry).find(
      (candidate) =>
        candidate.id !== playerId &&
        candidate.matchTypes.some((type) => type === 'discord-id' || type === 'uid')
    );
    if (identityCollision) {
      const field = identityCollision.matchTypes.includes('discord-id') ? 'Discord ID' : 'UID';
      throw new Error(`この${field}は別のプレイヤーに登録されています`);
    }
    const player = updatePlayer(db, playerId, {
      uniteName: entry.name,
      discordUserId: entry.discordUserId,
      uid: entry.uid,
      mainRole: entry.role,
    });
    const latest = latestExternalStats(db, playerId);
    if (latest) {
      updateLatestExternalStats(db, playerId, entry);
    } else if (hasStats) {
      recordExternalStats(db, playerId, entry, { source: 'manual' });
    }
    if (hasStats) reseedUnplayedRating(db, playerId, entry);
    db.exec('COMMIT');
    return player;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function playerDeleteSummary(db, playerId) {
  const player = getPlayer(db, playerId);
  if (!player) return null;
  return {
    player,
    externalStats: Number(
      db.prepare('SELECT COUNT(*) AS count FROM external_stats WHERE player_id = ?').get(playerId)
        .count
    ),
    ratings: Number(
      db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = ?').get(playerId)
        .count
    ),
  };
}

export function deletePlayer(db, playerId) {
  const player = getPlayer(db, playerId);
  if (!player) return false;
  db.prepare('DELETE FROM players WHERE id = ?').run(playerId);
  return true;
}

export function linkDiscordUser(db, playerId, discordUserId) {
  const target = getPlayer(db, playerId);
  if (!target) throw new Error(`player not found: ${playerId}`);
  if (target.discord_user_id && target.discord_user_id !== String(discordUserId)) {
    throw new Error(`${target.unite_name} は既に別のDiscord IDに紐付いています`);
  }
  const existing = findPlayerByDiscordId(db, discordUserId);
  if (existing && existing.id !== playerId) {
    throw new Error(`Discord ID ${discordUserId} は既に ${existing.unite_name} に紐付いています`);
  }
  return updatePlayer(db, playerId, { discordUserId: String(discordUserId) });
}

/** Ensure the single immutable profile seed exists for a player.
 * UniteX MMR is global across seasons: at most one is_current=1 row exists
 * per player (idx_player_ratings_current). season_id is only provenance.
 * The seed (source='profile-seed', idx_player_ratings_seed) is created once
 * at registration and is the fixed replay origin; later corrections must go
 * through saveRating() (manual adjustments), never a second seed.
 */
export function ensureRating(db, playerId, initialRating = null, seasonId = null) {
  const existing = currentRating(db, playerId);
  if (existing) return existing;
  const seed = db
    .prepare("SELECT * FROM player_ratings WHERE player_id = ? AND source = 'profile-seed' ORDER BY id ASC LIMIT 1")
    .get(playerId);
  if (seed) {
    db.prepare('UPDATE player_ratings SET is_current = 1 WHERE id = ?').run(seed.id);
    return currentRating(db, playerId);
  }
  const value = initialRating ?? createInitialRating();
  const sid = seasonId ?? getActiveSeason(db).id;
  try {
    db.prepare(
      `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
       VALUES (?, ?, ?, ?, 0, 1, ?, 'profile-seed')`
    ).run(playerId, sid, value.mu, value.sigma, nowIso());
  } catch (error) {
    // Never absorb blindly: only a genuine seed race (another creator really
    // inserted this player's profile-seed first) may fall back. Anything else
    // (FOREIGN KEY, I/O, …) is rethrown. The verdict is based on the seed row
    // actually existing, not on the SQLite error code.
    const winner = db
      .prepare("SELECT * FROM player_ratings WHERE player_id = ? AND source = 'profile-seed' ORDER BY id ASC LIMIT 1")
      .get(playerId);
    if (!winner) throw error;
    const current = currentRating(db, playerId);
    if (current) return current;
    db.prepare('UPDATE player_ratings SET is_current = 1 WHERE id = ?').run(winner.id);
    return currentRating(db, playerId) ?? winner;
  }
  return currentRating(db, playerId);
}

/** Global current rating: exactly one is_current=1 row per player across seasons. */
export function currentRating(db, playerId) {
  return (
    db
      .prepare(
        'SELECT * FROM player_ratings WHERE player_id = ? AND is_current = 1 ORDER BY id DESC LIMIT 1'
      )
      .get(playerId) ?? null
  );
}

export function ratingHistory(db, playerId) {
  return db
    .prepare('SELECT * FROM player_ratings WHERE player_id = ? ORDER BY created_at ASC, id ASC')
    .all(playerId);
}

/**
 * Record an explicit manual adjustment as the global current rating.
 * This is NOT a second seed: the row is stored with source='manual-adjustment'
 * and participates in chronological replays as an event ordered by its
 * created_at (applied to the chain state at that position, with its games
 * taken as absolute). Replays therefore re-derive adjustments deterministically
 * instead of dropping them, and the immutable profile seed is never rewound.
 * season_id records which season was active when the adjustment was made.
 */
export function saveRating(db, playerId, { mu, sigma }, games = null) {
  const previous = currentRating(db, playerId);
  const sid = getActiveSeason(db).id;
  db.exec('BEGIN');
  try {
    if (previous) {
      db.prepare('UPDATE player_ratings SET is_current = 0 WHERE id = ?').run(previous.id);
    }
    const resolvedGames =
      typeof games === 'number' ? games : previous ? previous.games : 0;
    db.prepare(
      `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
       VALUES (?, ?, ?, ?, ?, 1, ?, 'manual-adjustment')`
    ).run(playerId, sid, mu, sigma, resolvedGames, nowIso());
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return currentRating(db, playerId);
}

/**
 * Register one validated entry with an explicit resolution decision.
 * Extended snapshot fields (fingerprint, seasonPokemon, OCR stats v2) may
 * arrive either inside validatedResult.data or via meta; validateEntry()
 * whitelists its output, so callers that cannot extend it pass them in meta.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ data: Object }} validatedResult output of validateEntry() (or compatible)
 * @param {{ action: 'create'|'update', playerId?: number }} [resolution]
 * @param {{ source?: string, observedAt?: string, raw?: unknown,
 *           fingerprint?: string|null,
 *           seasonPokemon?: Array<{slot: number, name?: string, games?: number|null, winRate?: number|null}>,
 *           matchHistory?: Array<Object>|null }} [meta]
 * @returns {{ action: string, player: Object, created: boolean, skippedExternalStats?: boolean }}
 */
export function registerEntry(db, validatedResult, resolution = { action: 'create' }, meta = {}) {
  const entry = validatedResult.data;
  let player;

  if (resolution.action === 'update') {
    player = getPlayer(db, Number(resolution.playerId));
    if (!player) throw new Error(`更新先プレイヤーが見つかりません(id=${resolution.playerId})`);
    const patch = {};
    // UNITE names can change between OCR runs; keep identity keys unless changed.
    if (entry.name && canonicalName(entry.name) !== player.unite_name_normalized) {
      patch.uniteName = entry.name;
    }
    if (entry.discordUserId && !player.discord_user_id) patch.discordUserId = entry.discordUserId;
    if (entry.uid && !player.uid) patch.uid = entry.uid;
    if (entry.role && !player.main_role) patch.mainRole = entry.role;
    if (Object.keys(patch).length > 0) player = updatePlayer(db, player.id, patch);
  } else {
    player = createPlayer(db, {
      name: entry.name,
      discordUserId: entry.discordUserId,
      uid: entry.uid,
      mainRole: entry.role,
    });
    const initial = computeInitialRating(entry);
    ensureRating(db, player.id, initial);
  }

  // Duplicate snapshot policy: the same source fingerprint means the same
  // screenshot was already recorded -> keep identity patching above but do
  // not append a duplicate observation.
  const fingerprint = meta.fingerprint ?? entry.fingerprint ?? null;
  // validateEntry() whitelists its output, so matchHistory normally arrives
  // via meta (registerPlayers forwards the raw pre-validation row); keep the
  // entry-level fallback for direct callers that embed it in validated data.
  const matchHistory = meta.matchHistory ?? entry.matchHistory ?? null;
  const skippedExternalStats =
    Boolean(fingerprint) && hasExternalStatsFingerprint(db, player.id, fingerprint);
  const statsEntry = withKnownPeak(entry, latestExternalStats(db, player.id));

  const hasStats =
    [
      entry.rank,
      entry.rating,
      entry.rankPoints,
      entry.winRate,
      entry.battles,
      entry.rankClass,
      entry.peakRank,
      entry.peakRankClass,
      entry.peakRankPoints,
      entry.mvpRate,
      entry.wins,
      entry.losses,
      entry.mvps,
      entry.knockouts,
      entry.score,
      entry.streakCurrent,
      entry.streakLoss,
      entry.streakBest,
      entry.guild,
      entry.favoritePokemon,
    ].some((value) => value !== null && value !== undefined) || Array.isArray(matchHistory);
  if (hasStats && !skippedExternalStats) {
    const externalStatsId = recordExternalStats(
      db,
      player.id,
      {
        rank: statsEntry.rank,
        rating: statsEntry.rating ?? null,
        rankPoints: statsEntry.rankPoints ?? null,
        rankClass: statsEntry.rankClass ?? null,
        peakRank: statsEntry.peakRank ?? null,
        peakRankClass: statsEntry.peakRankClass ?? null,
        peakRankPoints: statsEntry.peakRankPoints ?? null,
        winRate: statsEntry.winRate ?? null,
        battles: statsEntry.battles ?? null,
        mvpRate: entry.mvpRate ?? null,
        wins: entry.wins ?? null,
        losses: entry.losses ?? null,
        mvps: entry.mvps ?? null,
        knockouts: entry.knockouts ?? null,
        score: entry.score ?? null,
        streakCurrent: entry.streakCurrent ?? null,
        streakLoss: entry.streakLoss ?? null,
        streakBest: entry.streakBest ?? null,
        guild: entry.guild ?? null,
        favoritePokemon: entry.favoritePokemon ?? null,
        matchHistory,
        fingerprint,
      },
      { source: meta.source, observedAt: meta.observedAt, raw: meta.raw ?? validatedResult.input }
    );
    // Season Pokemon rows belong to the same snapshot. registerPlayers wraps
    // this in its BEGIN/COMMIT batch transaction; standalone callers get
    // per-statement autocommit, which is acceptable for direct bot/test use.
    if (Array.isArray(meta.seasonPokemon) && meta.seasonPokemon.length > 0) {
      insertExternalPokemonStats(db, externalStatsId, meta.seasonPokemon);
    }
  }
  if (hasStats && !skippedExternalStats) reseedUnplayedRating(db, player.id, statsEntry);
  const result = { action: resolution.action, player, created: resolution.action !== 'update' };
  if (skippedExternalStats) result.skippedExternalStats = true;
  return result;
}

/**
 * Decide how a validated entry should be stored when the caller did not specify.
 * Confident matches (Discord ID / UID) update automatically; exact-name matches
 * and ambiguity are surfaced for human confirmation.
 */
export function decideResolution(candidates) {
  if (!candidates || candidates.length === 0) return { action: 'create', auto: true };
  const confident = candidates.find((c) =>
    c.matchTypes.some((t) => t === 'discord-id' || t === 'uid')
  );
  if (confident) return { action: 'update', playerId: confident.id, auto: true };
  const exact = candidates.filter((c) => c.matchTypes.includes('exact-name'));
  if (exact.length === 1) return { action: 'confirm-update', playerId: exact[0].id, auto: false };
  return { action: 'confirm-choice', candidates, auto: false };
}

/**
 * View model shared by web UI and Discord embeds.
 */
export function getDisplayProfile(db, playerRef) {
  const player =
    typeof playerRef === 'object' && playerRef !== null && !Array.isArray(playerRef)
      ? playerRef
      : getPlayer(db, Number(playerRef));
  if (!player) return null;
  const stats = latestExternalStats(db, player.id);
  const ratingRow = currentRating(db, player.id);
  const ratingValue = ratingRow
    ? { mu: ratingRow.mu, sigma: ratingRow.sigma }
    : createInitialRating();
  const games = ratingRow?.games ?? 0;
  const matchHistory = (() => {
    if (!stats?.match_history_json) return [];
    try {
      const parsed = JSON.parse(stats.match_history_json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();
  return {
    identity: {
      id: player.id,
      uniteName: player.unite_name,
      discordUserId: player.discord_user_id,
      discordName: player.discord_name ?? null,
      uid: player.uid,
      mainRole: player.main_role,
      createdAt: player.created_at,
      updatedAt: player.updated_at,
    },
    externalStats: stats
      ? {
          rank: stats.rank,
          rating: stats.rating,
          winRate: stats.win_rate,
          battles: stats.battles,
          rankClass: stats.rank_class,
          rankPoints: stats.rank_points,
          peakRank: stats.peak_rank,
          peakRankClass: stats.peak_rank_class,
          peakRankPoints: stats.peak_rank_points,
          mvpRate: stats.mvp_rate,
          wins: stats.wins,
          losses: stats.losses,
          mvps: stats.mvps,
          knockouts: stats.knockouts,
          score: stats.score,
          guild: stats.guild,
          favoritePokemon: stats.favorite_pokemon,
          streakCurrent: stats.streak_current,
          streakLoss: stats.streak_loss,
          streakBest: stats.streak_best,
          seasonPokemon: externalPokemonStatsForStatsId(db, stats.id).map((row) => ({
            slot: row.slot,
            pokemonName: row.pokemon_name,
            games: row.games,
            winRate: row.win_rate,
          })),
          matchHistory,
          observedAt: stats.observed_at,
          source: stats.source,
        }
      : null,
    unitexRating: {
      mu: ratingValue.mu,
      sigma: ratingValue.sigma,
      games,
      displayRate: displayRate(ratingValue),
      confidence: confidenceLabel(ratingValue, games),
    },
    config: RATING_CONFIG,
  };
}
