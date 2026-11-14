/**
 * Match-result import, persistence and rating provenance.
 *
 * The browser sends only human-confirmed structured observations.  This module
 * treats those observations as untrusted: it normalizes names/aliases, then
 * validates every row again immediately before a transaction.  OCR values are
 * never clamped or rounded here; out-of-range values remain errors.
 */
import { canonicalName, normalizeName } from './models.js';
import { currentRating, getPlayer } from './player-service.js';
import { findPlayerCandidates, getActiveSeason } from './external-stats.js';
import { rateTeams, createInitialRating } from './rating.js';

export const MATCH_SIDES = Object.freeze(['left', 'right']);
export const MATCH_LIMITS = Object.freeze({
  SCORE_MAX: 1_000_000,
  PLAYER_SCORE_MAX: 100_000,
  COUNT_MAX: 100_000,
  PERFORMANCE_MAX: 100_000,
  DAMAGE_MAX: 100_000_000,
  PERCENT_MAX: 100,
  LEVEL_MIN: 1,
  LEVEL_MAX: 20,
  FINGERPRINT_MAX: 200,
  NAME_MAX: 50,
});

function nowIso() {
  return new Date().toISOString();
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : value;
  if (typeof value !== 'string') return value;
  const text = value.trim().replace(/[,，\s\u00a0_]/g, '');
  if (!text) return null;
  const percentless = text.endsWith('%') ? text.slice(0, -1) : text;
  const match = percentless.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([kKmM])?$/);
  if (!match) {
    const parsed = Number(percentless);
    return Number.isFinite(parsed) ? parsed : value;
  }
  const multiplier = match[2]?.toLowerCase() === 'm' ? 1_000_000 : match[2] ? 1_000 : 1;
  const parsed = Number(match[1]) * multiplier;
  return Number.isFinite(parsed) ? parsed : value;
}

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;
  const text = normalizeName(value);
  if (!text) return null;
  return text;
}

/** Normalize accepted client aliases without changing numeric precision. */
export function normalizeMatchObservation(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const teamScores = input.teamScores ?? input.scores ?? {};
  const scoreFor = (side, aliases) =>
    finiteNumber(
      teamScores[side] ??
        teamScores[side === 'left' ? 'team1' : 'team2'] ??
        aliases.map((key) => input[key]).find((value) => value !== undefined) ??
        null
    );
  const players = Array.isArray(input.players) ? input.players : [];
  return {
    sourceFingerprint:
      typeof (input.sourceFingerprint ?? input.fingerprint) === 'string'
        ? (input.sourceFingerprint ?? input.fingerprint).trim()
        : null,
    winner: normalizeSide(input.winner ?? input.winnerSide ?? input.winnerTeam),
    teamScores: {
      left: scoreFor('left', ['leftScore', 'team1Score']),
      right: scoreFor('right', ['rightScore', 'team2Score']),
    },
    observedAt: input.observedAt ?? input.observed_at ?? null,
    source:
      input.source === undefined || input.source === null
        ? 'ocr'
        : typeof input.source === 'string'
          ? input.source.trim()
          : input.source,
    confirmed: input.confirmed === true,
    allowLogicalDuplicate: input.allowLogicalDuplicate === true,
    players: players.map((row) => normalizeMatchPlayer(row)),
    rawObservation: input.rawObservation ?? input.rawPayload ?? input.raw ?? null,
  };
}

/**
 * Strict side normalization for server-side validation.
 * Only positional aliases are accepted here: left/team1 and right/team2
 * (case-insensitive). Result labels such as WIN/LOSE or winner/loser must
 * NOT be coerced into a side at this layer; OCR label interpretation lives
 * at the OCR/parser boundary (app/public/js/match-ocr/layout.js inferWinner).
 */
export function normalizeSide(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (text === 'team1' || text === 'left') return 'left';
  if (text === 'team2' || text === 'right') return 'right';
  return text;
}

function normalizeMatchPlayer(row = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) row = {};
  const detail = row.detail && typeof row.detail === 'object' ? row.detail : {};
  const battle = row.battleData && typeof row.battleData === 'object' ? row.battleData : {};
  const value = (key, ...aliases) =>
    row[key] ??
    detail[key] ??
    battle[key] ??
    aliases
      .map((alias) => row[alias] ?? detail[alias] ?? battle[alias])
      .find((v) => v !== undefined);
  const normalized = {
    side: normalizeSide(row.side ?? row.team),
    slot: finiteNumber(row.slot ?? row.index),
    playerId: finiteNumber(row.playerId ?? row.player_id),
    name: textOrNull(row.name ?? row.playerName ?? row.player_name),
    pokemon: textOrNull(row.pokemon ?? row.pokemonName),
    level: finiteNumber(value('level')),
    score: finiteNumber(value('score')),
    kos: finiteNumber(value('kos', 'knockouts', 'ko')),
    assists: finiteNumber(value('assists', 'assist')),
    performance: finiteNumber(value('performance', 'rating', 'performanceValue')),
    damageDealt: finiteNumber(value('damageDealt', 'damage_dealt', 'damage')),
    damageDealtPct: finiteNumber(value('damageDealtPct', 'damage_dealt_pct', 'damagePercent')),
    damageTaken: finiteNumber(value('damageTaken', 'damage_taken')),
    damageTakenPct: finiteNumber(value('damageTakenPct', 'damage_taken_pct')),
    healing: finiteNumber(value('healing')),
    healingPct: finiteNumber(value('healingPct', 'healing_pct')),
    rawObservation: row.rawObservation ?? row.rawPayload ?? row.raw ?? null,
  };
  return normalized;
}

function error(field, message) {
  return { field, message };
}

function addNumericError(errors, rowIndex, field, value, min, max, integer = false) {
  if (value === null || value === undefined || value === '') return;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(error(`players[${rowIndex}].${field}`, `${field} は有限数で指定してください`));
    return;
  }
  if (integer && !Number.isInteger(value)) {
    errors.push(error(`players[${rowIndex}].${field}`, `${field} は整数で指定してください`));
  }
  if (value < min || value > max) {
    errors.push(error(`players[${rowIndex}].${field}`, `${field} は${min}〜${max}の範囲で指定してください`));
  }
}

/**
 * Strict server-side validation.  `requireMappings` is used only for rating
 * updates; save-only imports may intentionally retain unresolved names.
 */
export function validateMatchPayload(db, input = {}, { requireMappings = false } = {}) {
  const data = normalizeMatchObservation(input);
  const errors = [];
  if (!data.sourceFingerprint || data.sourceFingerprint.length > MATCH_LIMITS.FINGERPRINT_MAX) {
    errors.push(error('sourceFingerprint', 'source fingerprint は必須です'));
  }
  if (
    data.observedAt !== null &&
    (typeof data.observedAt !== 'string' || !data.observedAt.trim() || !Number.isFinite(Date.parse(data.observedAt)))
  ) {
    errors.push(error('observedAt', 'observedAt は有効な日時文字列で指定してください'));
  }
  if (data.source !== 'ocr') errors.push(error('source', 'source は ocr で指定してください'));
  if (!MATCH_SIDES.includes(data.winner)) errors.push(error('winner', 'winner は left または right で指定してください'));
  for (const side of MATCH_SIDES) {
    const score = data.teamScores[side];
    if (typeof score !== 'number' || !Number.isInteger(score) || score < 0 || score > MATCH_LIMITS.SCORE_MAX) {
      errors.push(error(`teamScores.${side}`, 'チームスコアは0以上の整数で指定してください'));
    }
  }
  // Winner/score consistency: the winner side must outscore the other side.
  // Draws are not supported in the current spec, so ties are also rejected.
  if (
    MATCH_SIDES.includes(data.winner) &&
    Number.isInteger(data.teamScores.left) &&
    Number.isInteger(data.teamScores.right)
  ) {
    const { left, right } = data.teamScores;
    if (left === right) {
      errors.push(error('winner', '同点はdrawとして扱えません。winner側が上回るスコアを指定してください'));
    } else if (data.winner === 'left' && left < right) {
      errors.push(error('winner', 'winner=left の場合は leftScore が rightScore を上回る必要があります'));
    } else if (data.winner === 'right' && right < left) {
      errors.push(error('winner', 'winner=right の場合は rightScore が leftScore を上回る必要があります'));
    }
  }
  if (data.players.length !== 10) errors.push(error('players', '試合結果は10人分の行が必要です'));
  const positions = new Set();
  const playerIds = new Set();
  for (const [index, row] of data.players.entries()) {
    if (!MATCH_SIDES.includes(row.side)) errors.push(error(`players[${index}].side`, 'side は left/right で指定してください'));
    if (!Number.isInteger(row.slot) || row.slot < 1 || row.slot > 5) {
      errors.push(error(`players[${index}].slot`, 'slot は1〜5の整数で指定してください'));
    }
    const position = `${row.side}:${row.slot}`;
    if (positions.has(position)) errors.push(error(`players[${index}]`, 'side/slot が重複しています'));
    positions.add(position);
    if (typeof row.name !== 'string' || !row.name || row.name.length > MATCH_LIMITS.NAME_MAX) {
      errors.push(error(`players[${index}].name`, 'プレイヤー名は必須です'));
    }
    if (row.pokemon !== null && row.pokemon !== undefined && typeof row.pokemon !== 'string') {
      errors.push(error(`players[${index}].pokemon`, 'pokemon は文字列で指定してください'));
    } else if (typeof row.pokemon === 'string' && row.pokemon.length > MATCH_LIMITS.NAME_MAX) {
      errors.push(error(`players[${index}].pokemon`, `pokemon は${MATCH_LIMITS.NAME_MAX}文字以内で指定してください`));
    }
    if (row.playerId !== null && row.playerId !== undefined) {
      if (!Number.isInteger(row.playerId) || row.playerId < 1) {
        errors.push(error(`players[${index}].playerId`, 'playerId は正整数で指定してください'));
      } else {
        if (playerIds.has(row.playerId)) errors.push(error(`players[${index}].playerId`, '同じplayerIdを複数行へ割り当てられません'));
        playerIds.add(row.playerId);
        if (db && !getPlayer(db, row.playerId)) {
          errors.push(
            error(
              `players[${index}].playerId`,
              `playerId=${row.playerId} のプレイヤーが存在しません`
            )
          );
        }
      }
    } else if (requireMappings) {
      errors.push(error(`players[${index}].playerId`, 'Rating更新には10人全員のplayer mappingが必要です'));
    }
    addNumericError(errors, index, 'level', row.level, MATCH_LIMITS.LEVEL_MIN, MATCH_LIMITS.LEVEL_MAX, true);
    addNumericError(errors, index, 'score', row.score, 0, MATCH_LIMITS.PLAYER_SCORE_MAX, true);
    addNumericError(errors, index, 'kos', row.kos, 0, MATCH_LIMITS.COUNT_MAX, true);
    addNumericError(errors, index, 'assists', row.assists, 0, MATCH_LIMITS.COUNT_MAX, true);
    addNumericError(errors, index, 'performance', row.performance, 0, MATCH_LIMITS.PERFORMANCE_MAX, true);
    addNumericError(errors, index, 'damageDealt', row.damageDealt, 0, MATCH_LIMITS.DAMAGE_MAX, true);
    addNumericError(errors, index, 'damageTaken', row.damageTaken, 0, MATCH_LIMITS.DAMAGE_MAX, true);
    addNumericError(errors, index, 'healing', row.healing, 0, MATCH_LIMITS.DAMAGE_MAX, true);
    addNumericError(errors, index, 'damageDealtPct', row.damageDealtPct, 0, MATCH_LIMITS.PERCENT_MAX);
    addNumericError(errors, index, 'damageTakenPct', row.damageTakenPct, 0, MATCH_LIMITS.PERCENT_MAX);
    addNumericError(errors, index, 'healingPct', row.healingPct, 0, MATCH_LIMITS.PERCENT_MAX);
  }
  if (data.players.length === 10 && positions.size !== 10) {
    errors.push(error('players', 'left/right各slot 1〜5を一意に指定してください'));
  }
  if (requireMappings && data.confirmed !== true) errors.push(error('confirmed', 'Rating更新には人間による確認が必要です'));
  return { ok: errors.length === 0, data, errors };
}

function exactCandidates(db, name) {
  if (!db || !name) return [];
  return db
    .prepare('SELECT * FROM players WHERE unite_name_normalized = ? ORDER BY id ASC')
    .all(canonicalName(name));
}

/** Exact-name-only automatic mapping; fuzzy matches are suggestions only. */
export function resolveMatchPlayers(db, input) {
  const data = normalizeMatchObservation(input);
  const unresolved = [];
  const players = data.players.map((row, index) => {
    if (row.playerId !== null && row.playerId !== undefined) return row;
    const candidates = exactCandidates(db, row.name);
    if (candidates.length === 1) return { ...row, playerId: candidates[0].id };
    unresolved.push({ index, name: row.name, candidates });
    return row;
  });
  return { data: { ...data, players }, unresolved };
}

function serialize(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function sourcePayload(data) {
  return serialize(data.rawObservation ?? data);
}

function storedMatch(db, id) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
  if (!match) return null;
  const players = db.prepare(
    `SELECT mp.*, p.unite_name AS mapped_unite_name
       FROM match_players mp LEFT JOIN players p ON p.id = mp.player_id
      WHERE mp.match_id = ? ORDER BY mp.side ASC, mp.slot ASC`
  ).all(id);
  const ratingRows = db.prepare(
    `SELECT pr.*, p.unite_name
       FROM player_ratings pr JOIN players p ON p.id = pr.player_id
      WHERE pr.match_id = ? ORDER BY pr.id ASC`
  ).all(id);
  const ratingChanges = ratingRows.map((row) => {
    // Global rating chain: predecessors are ordered by id, which follows the
    // chronological (observed_at, id) replay order. No season filter: MMR is
    // global and season_id is only provenance.
    const before = db.prepare(
      `SELECT mu, sigma, games
         FROM player_ratings
        WHERE player_id = ? AND id < ?
        ORDER BY id DESC LIMIT 1`
    ).get(row.player_id, row.id) ?? null;
    return {
      ...row,
      playerName: row.unite_name,
      before,
      after: { mu: row.mu, sigma: row.sigma, games: row.games },
      delta: before ? { mu: row.mu - before.mu, sigma: row.sigma - before.sigma } : null,
    };
  });
  return { ...match, players, ratingRows, ratingChanges };
}

function storedMatchRows(db, matchId) {
  return db
    .prepare('SELECT * FROM match_players WHERE match_id = ? ORDER BY side ASC, slot ASC')
    .all(matchId);
}

/** Rebuild the rating input from the persisted match facts only. */
function matchDataFromStored(match, rows, playerIds = new Map()) {
  return {
    sourceFingerprint: match.source_fingerprint,
    winner: match.winner_side,
    teamScores: { left: match.left_score, right: match.right_score },
    observedAt: match.observed_at,
    source: match.source,
    confirmed: true,
    players: rows.map((row) => ({
      side: row.side,
      slot: row.slot,
      playerId: playerIds.has(`${row.side}:${row.slot}`)
        ? playerIds.get(`${row.side}:${row.slot}`)
        : row.player_id,
      name: row.player_name,
      pokemon: row.pokemon,
      level: row.level,
      score: row.score,
      kos: row.kos,
      assists: row.assists,
      performance: row.performance,
      damageDealt: row.damage_dealt,
      damageDealtPct: row.damage_dealt_pct,
      damageTaken: row.damage_taken,
      damageTakenPct: row.damage_taken_pct,
      healing: row.healing,
      healingPct: row.healing_pct,
    })),
    rawObservation: null,
  };
}

/**
 * Validate the only mutable part of an upgrade request and return the
 * persisted match data with those mappings applied in memory.  All other
 * incoming player fields are deliberately ignored.
 */
function validateUpgradeInput(db, match, input) {
  const rows = storedMatchRows(db, match.id);
  const incoming = normalizeMatchObservation(input);
  const errors = [];
  const storedPositions = new Set(rows.map((row) => `${row.side}:${row.slot}`));
  const incomingPositions = new Set();
  const mapping = new Map();

  if (rows.length !== 10 || storedPositions.size !== 10) {
    errors.push(error('match_players', '保存済み試合の10ポジションが完全ではありません'));
  }
  if (incoming.confirmed !== true) {
    errors.push(error('confirmed', 'Rating更新には人間による確認が必要です'));
  }
  if (incoming.players.length !== 10) {
    errors.push(error('players', 'Rating更新には10行のmappingが必要です'));
  }
  for (const [index, row] of incoming.players.entries()) {
    if (!MATCH_SIDES.includes(row.side) || !Number.isInteger(row.slot)) {
      errors.push(error(`players[${index}]`, 'mappingのside/slotが不正です'));
      continue;
    }
    const position = `${row.side}:${row.slot}`;
    if (incomingPositions.has(position)) {
      errors.push(error(`players[${index}]`, 'mappingのside/slotが重複しています'));
    }
    incomingPositions.add(position);
    if (!storedPositions.has(position)) {
      errors.push(error(`players[${index}]`, '保存済みmatchのside/slot以外はmappingできません'));
    }
    if (row.playerId !== null && row.playerId !== undefined) {
      if (!Number.isInteger(row.playerId) || row.playerId < 1) {
        errors.push(error(`players[${index}].playerId`, 'playerId は正整数で指定してください'));
      } else if (!getPlayer(db, row.playerId)) {
        errors.push(error(`players[${index}].playerId`, `playerId=${row.playerId} のプレイヤーが存在しません`));
      } else {
        mapping.set(position, row.playerId);
      }
    }
  }
  if (incomingPositions.size !== storedPositions.size || [...storedPositions].some((position) => !incomingPositions.has(position))) {
    errors.push(error('players', 'mappingは保存済みmatchの全side/slotと一致させてください'));
  }
  if (errors.length > 0) throw validationError({ errors });

  const data = matchDataFromStored(match, rows, mapping);
  const validation = validateMatchPayload(db, data, { requireMappings: true });
  if (!validation.ok) throw validationError(validation);
  return { data: validation.data, rows, mapping };
}

function playerView(db, row) {
  const rating = row.playerId ? currentRating(db, row.playerId) : null;
  return {
    side: row.side,
    slot: row.slot,
    playerId: row.playerId ?? null,
    name: row.name,
    before: rating ? { mu: rating.mu, sigma: rating.sigma, games: rating.games } : null,
  };
}

/**
 * Incremental rating estimate from the CURRENT ratings (registration order
 * is ignored here). This is only a preview: the persisted result is always
 * produced by rebuildMatchRatingsInTransaction(), which replays every rated
 * match in (observed_at, id) order, so a backfilled past match may settle
 * differently than this preview suggests.
 */
function ratingPreviewForData(db, data) {
  const bySide = Object.fromEntries(MATCH_SIDES.map((side) => [side, []]));
  for (const row of data.players) bySide[row.side].push(row);
  for (const side of MATCH_SIDES) bySide[side].sort((a, b) => a.slot - b.slot);
  const teams = MATCH_SIDES.map((side) =>
    bySide[side].map((row) => {
      const current = currentRating(db, row.playerId);
      const value = current ? { mu: current.mu, sigma: current.sigma } : createInitialRating();
      return value;
    })
  );
  const ranks = data.winner === 'left' ? [0, 1] : [1, 0];
  const rated = rateTeams(teams, ranks);
  const changes = [];
  for (const side of MATCH_SIDES) {
    for (const row of bySide[side]) {
      const current = currentRating(db, row.playerId);
      const before = current
        ? { mu: current.mu, sigma: current.sigma, games: current.games }
        : { ...createInitialRating(), games: 0 };
      const next = rated[MATCH_SIDES.indexOf(side)][bySide[side].indexOf(row)];
      changes.push({
        ...playerView(db, row),
        before,
        after: { mu: next.mu, sigma: next.sigma, games: before.games + 1 },
        delta: { mu: next.mu - before.mu, sigma: next.sigma - before.sigma },
      });
    }
  }
  return { changes };
}

/** Return OCR/player mapping preview without writing anything. */
export function previewMatch(db, input = {}) {
  const resolved = resolveMatchPlayers(db, input);
  const validation = validateMatchPayload(db, resolved.data);
  const candidates = resolved.data.players.map((row) =>
    findPlayerCandidates(db, { name: row.name }).slice(0, 10).map((p) => ({
      playerId: p.id,
      uniteName: p.unite_name,
      matchTypes: p.matchTypes,
    }))
  );
  const result = {
    ...validation,
    players: resolved.data.players.map((row, index) => ({
      ...row,
      candidates: candidates[index],
    })),
    duplicateCandidates: validation.ok
      ? findLogicalDuplicateMatches(db, validation.data, {
          excludeFingerprint: validation.data.sourceFingerprint,
        })
      : [],
  };
  if (validation.ok && resolved.unresolved.length === 0) {
    result.rating = ratingPreviewForData(db, resolved.data);
  }
  return result;
}

/**
 * Canonical logical key of a match: side-specific sorted rosters + winner +
 * scores. Image fingerprints change with crop/retake, and observedAt is set
 * at OCR time, so neither belongs in the key; the roster+score combination
 * is the stable identity of "the same game".
 */
export function logicalMatchKey(data) {
  const namesFor = (side) =>
    (data.players ?? [])
      .filter((row) => row.side === side)
      .map((row) => canonicalName(row.name ?? row.player_name ?? ''))
      .sort();
  return JSON.stringify({
    w: data.winner ?? data.winner_side,
    l: data.teamScores?.left ?? data.left_score,
    r: data.teamScores?.right ?? data.right_score,
    left: namesFor('left'),
    right: namesFor('right'),
  });
}

function logicalKeyForStored(match, rows) {
  return logicalMatchKey({
    winner: match.winner_side,
    teamScores: { left: match.left_score, right: match.right_score },
    players: rows.map((row) => ({ side: row.side, name: row.player_name })),
  });
}

/**
 * Find already-stored matches that look like the same game (same rosters,
 * winner and scores) but arrived under a different image fingerprint.
 * Same-roster/same-score rematches are possible, so results are CANDIDATES
 * for human confirmation, never automatic deletions or hard rejects on
 * their own (the save path requires explicit confirmation instead).
 */
export function findLogicalDuplicateMatches(
  db,
  data,
  { excludeFingerprint = null, excludeMatchId = null } = {}
) {
  if (!data || !Array.isArray(data.players) || data.players.length !== 10) return [];
  const leftScore = data.teamScores?.left ?? data.left_score;
  const rightScore = data.teamScores?.right ?? data.right_score;
  const winner = data.winner ?? data.winner_side;
  if (!MATCH_SIDES.includes(winner)) return [];
  if (!Number.isInteger(leftScore) || !Number.isInteger(rightScore)) return [];
  const key = logicalMatchKey(data);
  const out = [];
  // Prefilter on winner+scores (idx_matches_winner_scores) before the
  // per-candidate roster comparison; rosters still decide the verdict.
  const stored = db
    .prepare(
      `SELECT id, source_fingerprint, winner_side, left_score, right_score,
              observed_at, rating_updated
         FROM matches
        WHERE winner_side = ? AND left_score = ? AND right_score = ?
        ORDER BY id ASC`
    )
    .all(winner, leftScore, rightScore);
  for (const match of stored) {
    if (excludeFingerprint && match.source_fingerprint === excludeFingerprint) continue;
    if (excludeMatchId !== null && match.id === excludeMatchId) continue;
    const rows = storedMatchRows(db, match.id);
    if (rows.length !== 10) continue;
    if (logicalKeyForStored(match, rows) === key) {
      out.push({
        matchId: match.id,
        observedAt: match.observed_at,
        winnerSide: match.winner_side,
        leftScore: match.left_score,
        rightScore: match.right_score,
        ratingUpdated: match.rating_updated === 1,
      });
    }
  }
  return out;
}

function logicalDuplicateError(duplicates) {
  const ids = duplicates.map((item) => `#${item.matchId}`).join(', ');
  const errorObject = new Error(
    `同一試合の可能性があります(${ids})。別試合なら「重複候補を承知で保存」にチェックして再送してください`
  );
  errorObject.status = 400;
  errorObject.validationErrors = [
    { field: 'duplicate', message: `論理重複候補と一致しました: ${ids}` },
  ];
  errorObject.duplicateCandidates = duplicates;
  return errorObject;
}

function ratedMatchesChronological(db) {
  return db
    .prepare('SELECT * FROM matches WHERE rating_updated = 1 ORDER BY observed_at ASC, id ASC')
    .all();
}

/**
 * Deterministic chronological replay of every rated match.
 *
 * Ratings are rebuilt from each involved player's single immutable profile
 * seed (source='profile-seed') by replaying rated matches in
 * (observed_at ASC, id ASC) order, so inserting a past match yields the same
 * final ratings as if matches had been registered in chronological order.
 * Ties on observedAt break by match id. Seed rows are never deleted or
 * rewritten; match rows (source='match') are deleted and reinserted.
 *
 * Manual adjustments (source='manual-adjustment', e.g. saveRating) are replay
 * EVENTS, not casualties: each adjustment is re-applied at its created_at
 * position (ties belong to the past), with its games taken as absolute, and
 * reinserted with its original created_at/season so repeated replays converge.
 * season_id on rebuilt match rows records the season active at rebuild time
 * (provenance only; MMR itself is global).
 *
 * A rated match whose mappings are now incomplete (e.g. a player was
 * deleted) is SKIPPED and reported instead of failing the whole replay, so
 * one deletion can never brick future registrations.
 *
 * MUST be called inside the caller's transaction: it issues no BEGIN/COMMIT
 * itself. Use rebuildMatchRatings() for standalone use.
 *
 * @returns {{ replayed: number, skipped: number[], changesByMatch: Map<number, Array>, adjustments: number }}
 */
/**
 * Find the immutable replay origin for a player: the single profile seed.
 * Falls back to the oldest non-match row for pre-source-vocabulary databases,
 * and finally inserts a fresh seed (which then becomes the single seed).
 */
function replaySeedForPlayer(db, playerId, seasonId, replayedAt) {
  const seed =
    db
      .prepare(
        "SELECT * FROM player_ratings WHERE player_id = ? AND source = 'profile-seed' ORDER BY id ASC LIMIT 1"
      )
      .get(playerId) ??
    db
      .prepare(
        'SELECT * FROM player_ratings WHERE player_id = ? AND match_id IS NULL ORDER BY id ASC LIMIT 1'
      )
      .get(playerId);
  if (seed) return seed;
  const fresh = createInitialRating();
  db.prepare(
    `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
     VALUES (?, ?, ?, ?, 0, 1, ?, 'profile-seed')`
  ).run(playerId, seasonId, fresh.mu, fresh.sigma, replayedAt);
  return db
    .prepare(
      "SELECT * FROM player_ratings WHERE player_id = ? AND source = 'profile-seed' ORDER BY id ASC LIMIT 1"
    )
    .get(playerId);
}

function rebuildMatchRatingsInTransaction(db) {
  const matches = ratedMatchesChronological(db);
  if (matches.length === 0) return { replayed: 0, skipped: [], changesByMatch: new Map(), adjustments: 0 };
  const seasonId = getActiveSeason(db).id;
  const replayedAt = nowIso();
  const playersByMatch = new Map();
  const involved = new Set();
  for (const match of matches) {
    const rows = storedMatchRows(db, match.id);
    playersByMatch.set(match.id, rows);
    for (const row of rows) {
      if (row.player_id !== null && row.player_id !== undefined) involved.add(row.player_id);
    }
  }
  // Capture seeds and manual adjustments BEFORE deleting derived rows.
  // The seed row itself is never deleted or rewritten; match rows and
  // adjustment rows are regenerated deterministically below.
  const state = new Map();
  const pendingAdjustments = new Map();
  const seedIds = new Map();
  for (const playerId of involved) {
    const seed = replaySeedForPlayer(db, playerId, seasonId, replayedAt);
    seedIds.set(playerId, seed.id);
    state.set(playerId, { mu: seed.mu, sigma: seed.sigma, games: seed.games });
    pendingAdjustments.set(
      playerId,
      db
        .prepare(
          `SELECT * FROM player_ratings
            WHERE player_id = ? AND match_id IS NULL AND id <> ?
            ORDER BY created_at ASC, id ASC`
        )
        .all(playerId, seed.id)
    );
    db.prepare('DELETE FROM player_ratings WHERE player_id = ? AND id <> ?').run(playerId, seed.id);
    db.prepare('UPDATE player_ratings SET is_current = 0 WHERE player_id = ?').run(playerId);
    db.prepare('UPDATE player_ratings SET is_current = 1 WHERE id = ?').run(seed.id);
  }
  const adjustmentStatement = db.prepare(
    `INSERT INTO player_ratings
       (player_id, season_id, mu, sigma, games, is_current, created_at, match_id, source)
     VALUES (?, ?, ?, ?, ?, 0, ?, NULL, 'manual-adjustment')`
  );
  let adjustments = 0;
  // Apply every adjustment with created_at <= bound (ties belong to the past:
  // an adjustment recorded at the same instant targets the pre-match state).
  const applyPendingAdjustments = (playerId, bound) => {
    const queue = pendingAdjustments.get(playerId) ?? [];
    while (queue.length > 0 && queue[0].created_at <= bound) {
      const adjustment = queue.shift();
      adjustmentStatement.run(
        playerId,
        adjustment.season_id,
        adjustment.mu,
        adjustment.sigma,
        adjustment.games,
        adjustment.created_at
      );
      state.set(playerId, { mu: adjustment.mu, sigma: adjustment.sigma, games: adjustment.games });
      adjustments += 1;
    }
  };
  const skipped = [];
  const changesByMatch = new Map();
  const insertStatement = db.prepare(
    `INSERT INTO player_ratings
       (player_id, season_id, mu, sigma, games, is_current, created_at, match_id, source)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'match')`
  );
  for (const match of matches) {
    const rows = playersByMatch.get(match.id);
    if (rows.length !== 10 || rows.some((row) => row.player_id === null || row.player_id === undefined)) {
      skipped.push(match.id);
      continue;
    }
    const bySide = { left: [], right: [] };
    for (const row of rows) {
      if (!MATCH_SIDES.includes(row.side)) {
        bySide.left.length = 0;
        bySide.right.length = 0;
        break;
      }
      bySide[row.side].push(row);
    }
    if (bySide.left.length !== 5 || bySide.right.length !== 5) {
      skipped.push(match.id);
      continue;
    }
    for (const side of MATCH_SIDES) bySide[side].sort((a, b) => a.slot - b.slot);
    // Corrections recorded at or before match time shape this match's input.
    for (const row of rows) applyPendingAdjustments(row.player_id, match.observed_at);
    const teams = MATCH_SIDES.map((side) =>
      bySide[side].map((row) => {
        const current = state.get(row.player_id) ?? { ...createInitialRating(), games: 0 };
        return { mu: current.mu, sigma: current.sigma };
      })
    );
    const ranks = match.winner_side === 'left' ? [0, 1] : [1, 0];
    const rated = rateTeams(teams, ranks);
    const changes = [];
    for (const side of MATCH_SIDES) {
      for (let index = 0; index < bySide[side].length; index += 1) {
        const row = bySide[side][index];
        const before = state.get(row.player_id) ?? { ...createInitialRating(), games: 0 };
        const next = rated[MATCH_SIDES.indexOf(side)][index];
        insertStatement.run(
          row.player_id,
          seasonId,
          next.mu,
          next.sigma,
          before.games + 1,
          replayedAt,
          match.id
        );
        const after = { mu: next.mu, sigma: next.sigma, games: before.games + 1 };
        state.set(row.player_id, after);
        changes.push({
          side: row.side,
          slot: row.slot,
          playerId: row.player_id,
          name: row.player_name,
          before: { ...before },
          after,
          delta: { mu: after.mu - before.mu, sigma: after.sigma - before.sigma },
        });
      }
    }
    changesByMatch.set(match.id, changes);
  }
  // Corrections recorded after the last match still take effect, in order.
  for (const playerId of involved) applyPendingAdjustments(playerId, '\uffff');
  for (const playerId of involved) {
    db.prepare('UPDATE player_ratings SET is_current = 0 WHERE player_id = ?').run(playerId);
    const latest = db
      .prepare('SELECT id FROM player_ratings WHERE player_id = ? ORDER BY id DESC LIMIT 1')
      .get(playerId);
    if (latest) db.prepare('UPDATE player_ratings SET is_current = 1 WHERE id = ?').run(latest.id);
  }
  return { replayed: matches.length - skipped.length, skipped, changesByMatch, adjustments };
}

/**
 * Standalone chronological replay with its own transaction.
 * Inside saveMatch the in-transaction variant is used instead.
 */
export function rebuildMatchRatings(db) {
  db.exec('BEGIN');
  try {
    const result = rebuildMatchRatingsInTransaction(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function insertMatchPlayers(db, matchId, data) {
  const statement = db.prepare(
    `INSERT INTO match_players
      (match_id, side, slot, player_id, player_name, pokemon, level, score, kos, assists,
       performance, damage_dealt, damage_dealt_pct, damage_taken, damage_taken_pct,
       healing, healing_pct, raw_payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const row of data.players) {
    statement.run(
      matchId,
      row.side,
      row.slot,
      row.playerId ?? null,
      row.name,
      row.pokemon,
      row.level,
      row.score,
      row.kos,
      row.assists,
      row.performance,
      row.damageDealt,
      row.damageDealtPct,
      row.damageTaken,
      row.damageTakenPct,
      row.healing,
      row.healingPct,
      serialize(row.rawObservation ?? row)
    );
  }
}

function validationError(validation) {
  const errorObject = new Error(validation.errors.map((item) => item.message).join(' / '));
  errorObject.status = 400;
  errorObject.validationErrors = validation.errors;
  return errorObject;
}

/**
 * Persist a confirmed match.  The same fingerprint can be saved once; a
 * save-only row may later be upgraded to a rating update, but an already-rated
 * match is always returned as a duplicate and never rated twice.
 *
 * Rating-affecting paths (applyRating) rebuild the whole chronological chain
 * via rebuildMatchRatingsInTransaction(), so backfilled past matches settle
 * exactly as if they had been registered in (observed_at, id) order.
 */
export function saveMatch(db, input = {}, { applyRating = false } = {}) {
  // An upgrade is selected by the persisted fingerprint before validating the
  // rest of the incoming OCR payload.  Once a save-only row exists, its
  // winner, scores, names and statistics are immutable match facts; the
  // upgrade request can only confirm the match and attach player IDs to the
  // existing side/slot positions.
  const incoming = normalizeMatchObservation(input);
  if (incoming.sourceFingerprint) {
    const existing = db
      .prepare('SELECT * FROM matches WHERE source_fingerprint = ?')
      .get(incoming.sourceFingerprint);
    if (existing && applyRating && existing.rating_updated !== 1) {
      const upgrade = validateUpgradeInput(db, existing, input);
      if (!incoming.allowLogicalDuplicate) {
        const duplicates = findLogicalDuplicateMatches(db, upgrade.data, {
          excludeFingerprint: existing.source_fingerprint,
        });
        if (duplicates.length > 0) throw logicalDuplicateError(duplicates);
      }
      db.exec('BEGIN');
      try {
        for (const [position, playerId] of upgrade.mapping) {
          const [side, slot] = position.split(':');
          db.prepare(
            'UPDATE match_players SET player_id = ? WHERE match_id = ? AND side = ? AND slot = ?'
          ).run(playerId, existing.id, side, Number(slot));
        }
        db.prepare(
          'UPDATE matches SET rating_updated = 1, confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ?'
        ).run(nowIso(), existing.id);
        const rebuild = rebuildMatchRatingsInTransaction(db);
        db.exec('COMMIT');
        return {
          duplicate: true,
          rated: true,
          match: storedMatch(db, existing.id),
          rating: { changes: rebuild.changesByMatch.get(existing.id) ?? [] },
          replay: { replayed: rebuild.replayed, skipped: rebuild.skipped },
        };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  const resolved = resolveMatchPlayers(db, input);
  const validation = validateMatchPayload(
    db,
    { ...resolved.data, confirmed: resolved.data.confirmed },
    { requireMappings: applyRating }
  );
  if (!validation.ok) throw validationError(validation);
  const data = validation.data;
  const existing = db.prepare('SELECT * FROM matches WHERE source_fingerprint = ?').get(data.sourceFingerprint);
  if (existing) {
    if (!applyRating || existing.rating_updated === 1) {
      return {
        duplicate: true,
        rated: existing.rating_updated === 1,
        match: storedMatch(db, existing.id),
        rating: null,
      };
    }
    // The only unrated existing path is handled above so that persisted facts
    // remain authoritative.  Keep this defensive branch unreachable if the
    // database is concurrently changed between the two reads.
    throw new Error('試合のrating更新状態が競合しました。再試行してください');
  }
  if (applyRating && !incoming.allowLogicalDuplicate) {
    const duplicates = findLogicalDuplicateMatches(db, data, {
      excludeFingerprint: data.sourceFingerprint,
    });
    if (duplicates.length > 0) throw logicalDuplicateError(duplicates);
  }
  db.exec('BEGIN');
  try {
    const result = db.prepare(
      `INSERT INTO matches
        (source_fingerprint, winner_side, left_score, right_score, observed_at, source,
         confirmed_at, rating_updated, raw_payload, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(
      data.sourceFingerprint,
      data.winner,
      data.teamScores.left,
      data.teamScores.right,
      data.observedAt ?? nowIso(),
      data.source,
      data.confirmed ? nowIso() : null,
      sourcePayload(data),
      nowIso()
    );
    const matchId = Number(result.lastInsertRowid);
    insertMatchPlayers(db, matchId, data);
    let rating = null;
    let replay = null;
    if (applyRating) {
      db.prepare(
        'UPDATE matches SET rating_updated = 1, confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ?'
      ).run(nowIso(), matchId);
      const rebuild = rebuildMatchRatingsInTransaction(db);
      rating = { changes: rebuild.changesByMatch.get(matchId) ?? [] };
      replay = { replayed: rebuild.replayed, skipped: rebuild.skipped };
    }
    db.exec('COMMIT');
    return { duplicate: false, rated: applyRating, match: storedMatch(db, matchId), rating, ...(replay ? { replay } : {}) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Match history in match-time order. Registration time (created_at) is a
 * separate concern: a backfilled past match sorts with its observed_at, not
 * with "now".
 */
export function listMatches(db, limit = 100) {
  const count = Math.max(1, Math.min(500, Number(limit) || 100));
  return db.prepare('SELECT * FROM matches ORDER BY observed_at DESC, id DESC LIMIT ?').all(count);
}

export function getMatch(db, id) {
  const parsed = Number(id);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return storedMatch(db, parsed);
}
