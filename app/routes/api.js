import { Router } from 'express';
import express from 'express';
import { parseBulkEntries } from '../../core/import-parser.js';
import { validateBatch } from '../../core/validation.js';
import { findPlayerCandidates, STAT_SOURCES } from '../../core/external-stats.js';
import {
  buildTeams,
  pairwisePredictWin,
  partitionSignature,
  TEAM_LANES,
} from '../../core/team-builder.js';
import { ROLES } from '../../core/models.js';
import { createDiscordVoiceMover } from '../../core/discord-voice.js';
import { startTemporaryMatches } from '../../core/team-voice-service.js';
import {
  clearTeamBuilderState,
  readTeamBuilderState,
  writeTeamBuilderState,
} from '../../core/team-state-store.js';
import {
  decideResolution,
  getDisplayProfile,
  getPlayer,
  registerEntry,
  searchPlayersByName,
} from '../../core/player-service.js';
import { getMatch, listMatches, previewMatch, saveMatch } from '../../core/match-service.js';

function candidateView(player) {
  if (!player) return null;
  return {
    playerId: player.id,
    uniteName: player.unite_name,
    discordUserId: player.discord_user_id,
    matchTypes: player.matchTypes ?? [],
  };
}

function hydrateTeamDiscordNames(db, state) {
  const players = new Map();
  for (const candidate of state.candidates ?? []) {
    for (const team of candidate.teams ?? []) {
      for (const player of team.players ?? []) {
        if (!players.has(player.id)) players.set(player.id, getPlayer(db, player.id));
      }
    }
  }
  return {
    ...state,
    candidates: (state.candidates ?? []).map((candidate) => ({
      ...candidate,
      teams: (candidate.teams ?? []).map((team) => ({
        ...team,
        players: (team.players ?? []).map((player) => ({
          ...player,
          discordName: players.get(player.id)?.discord_name ?? null,
        })),
      })),
    })),
  };
}

const SEASON_POKEMON_MAX_ROWS = 10;
const MATCH_HISTORY_MAX_ENTRIES = 50;
const FINGERPRINT_MAX_LENGTH = 200;
const TEAM_CANDIDATE_COUNT = 10;

function normalizeTeamIds(value, field = 'teams') {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${field}は1人以上の配列で指定してください`);
  }
  const ids = value.map((id) => {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error(`${field}のplayerIdは正整数で指定してください`);
    }
    return id;
  });
  if (new Set(ids).size !== ids.length) throw new Error(`${field}内にplayerIdの重複があります`);
  return ids;
}

function normalizeTeamPairings(pairings, teamCount) {
  if (pairings === undefined) return [];
  if (!Array.isArray(pairings)) throw new Error('pairingsは配列で指定してください');
  const seen = new Set();
  const pairedTeams = new Set();
  return pairings.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new Error('pairingsは2チームの組み合わせで指定してください');
    }
    const [a, b] = pair;
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0 || a >= teamCount || b >= teamCount || a === b) {
      throw new Error('pairingsのteam indexが不正です');
    }
    const normalized = [Math.min(a, b), Math.max(a, b)];
    const key = normalized.join(':');
    if (seen.has(key)) throw new Error('pairingsに同じ組み合わせが重複しています');
    if (pairedTeams.has(normalized[0]) || pairedTeams.has(normalized[1])) {
      throw new Error('1つのTeamを複数の試合に割り当てることはできません');
    }
    seen.add(key);
    pairedTeams.add(normalized[0]);
    pairedTeams.add(normalized[1]);
    return normalized;
  });
}

function optionalTeamOption(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') throw new Error(`${field} は1以上の整数にしてください`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${field} は1以上の整数にしてください`);
  }
  return parsed;
}

const TEAM_ROLE_VALUES = new Set(ROLES);

function teamPreferenceValue(value, field, playerId) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !TEAM_LANES.includes(value)) {
    throw new Error(`preferences[${playerId}].${field} はtop/central/bottomのいずれかにしてください`);
  }
  return value;
}

/** Validate the optional per-player lane/role override map at the API edge. */
function normalizeTeamPreferences(raw, playerIds) {
  if (raw === undefined || raw === null) return new Map();
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('preferencesはplayerIdをキーにしたオブジェクトで指定してください');
  }
  const selected = new Set(playerIds);
  const result = new Map();
  for (const [rawId, value] of Object.entries(raw)) {
    const playerId = Number(rawId);
    if (!Number.isSafeInteger(playerId) || !selected.has(playerId)) {
      throw new Error(`preferencesに未選択または不正なplayerIdがあります: ${rawId}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`preferences[${playerId}]はオブジェクトで指定してください`);
    }
    const allowed = new Set([
      'firstLane',
      'secondLane',
      'role',
    ]);
    const unknown = Object.keys(value).find((key) => !allowed.has(key));
    if (unknown) throw new Error(`preferences[${playerId}].${unknown}は指定できません`);
    const firstLane = teamPreferenceValue(value.firstLane, 'firstLane', playerId);
    const secondLane = teamPreferenceValue(value.secondLane, 'secondLane', playerId);
    if (firstLane !== null && firstLane === secondLane) {
      throw new Error(`preferences[${playerId}]の第1希望と第2希望は別レーンにしてください`);
    }
    const roleSpecified = Object.prototype.hasOwnProperty.call(value, 'role');
    const role = roleSpecified && value.role !== null && value.role !== '' ? value.role : null;
    if (roleSpecified && role !== null && (typeof role !== 'string' || !TEAM_ROLE_VALUES.has(role))) {
      throw new Error(`preferences[${playerId}].roleは有効なRoleを指定してください`);
    }
    result.set(playerId, { firstLane, secondLane, role, roleSpecified });
  }
  return result;
}

/** Validate ids and build teams from the current database profiles. */
export function balanceRegisteredPlayers(db, body = {}) {
  if (!Array.isArray(body.playerIds) || body.playerIds.length < 2) {
    throw new Error('playerIdsは2人以上の配列で指定してください');
  }
  const ids = body.playerIds.map((value) => {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error('playerIdsは正整数の配列で指定してください');
    }
    return value;
  });
  if (new Set(ids).size !== ids.length) throw new Error('playerIdsに重複があります');
  const preferences = normalizeTeamPreferences(body.preferences, ids);

  const profiles = ids.map((id) => {
    const player = getPlayer(db, id);
    if (!player) throw new Error(`プレイヤーが見つかりません(id=${id})`);
    const profile = getDisplayProfile(db, player);
    const preference = preferences.get(id);
    return {
      id: profile.identity.id,
      name: profile.identity.uniteName,
      discordName: profile.identity.discordName,
      mu: profile.unitexRating.mu,
      sigma: profile.unitexRating.sigma,
      displayRate: profile.unitexRating.displayRate,
      externalStats: profile.externalStats
        ? {
            rank: profile.externalStats.rank,
            rankClass: profile.externalStats.rankClass,
            rankPoints: profile.externalStats.rankPoints,
            winRate: profile.externalStats.winRate,
          }
        : null,
      role: preference?.roleSpecified ? preference.role : profile.identity.mainRole,
      ...(preference
        ? {
            preferences: {
              firstLane: preference.firstLane,
              secondLane: preference.secondLane,
            },
          }
        : {}),
    };
  });

  const options = {};
  const teamCount = optionalTeamOption(body.teamCount, 'teamCount');
  const teamSize = optionalTeamOption(body.teamSize, 'teamSize');
  if (teamCount !== undefined) options.teamCount = teamCount;
  if (teamSize !== undefined) options.teamSize = teamSize;
  options.computeQuality = true;
  const candidates = [];
  const excluded = [];
  const exactCandidateCache = {};
  let baselineWPD = null;
  for (let index = 0; index < TEAM_CANDIDATE_COUNT; index += 1) {
    const result = buildTeams(profiles, {
      ...options,
      exactCandidateCache,
      seed: index,
      ...(excluded.length > 0
        ? { excludePartitions: excluded, rerollBaselineWPD: baselineWPD }
        : {}),
    });
    if (result.teams.length === 0) break;
    candidates.push(result);
    excluded.push(partitionSignature(result.teams.map((team) => team.players)));
    baselineWPD =
      baselineWPD === null
        ? result.overall.worstPairDeviation
        : Math.min(baselineWPD, result.overall.worstPairDeviation);
  }

  const result = candidates[0];
  return {
    teams: result.teams,
    overall: result.overall,
    quality: result.quality,
    balanceDifferencePercent: result.balanceDifferencePercent,
    meta: result.meta,
    candidates,
  };
}

/** Recompute only the selected team matchups from current DB ratings. */
export function predictRegisteredTeams(db, body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('チーム予測の入力が不正です');
  }
  if (!Array.isArray(body.teams) || body.teams.length < 2) {
    throw new Error('teamsは2チーム以上の配列で指定してください');
  }
  const teams = body.teams.map((team) => normalizeTeamIds(team));
  const allIds = teams.flat();
  if (new Set(allIds).size !== allIds.length) {
    throw new Error('チーム間でplayerIdが重複しています');
  }
  const ratings = teams.map((ids) => ids.map((id) => {
    const player = getPlayer(db, id);
    if (!player) throw new Error(`プレイヤーが見つかりません(id=${id})`);
    const profile = getDisplayProfile(db, player);
    return { mu: profile.unitexRating.mu, sigma: profile.unitexRating.sigma };
  }));
  const pairings = normalizeTeamPairings(body.pairings, teams.length);
  return {
    predictions: pairings.map(([a, b]) => {
      const probability = pairwisePredictWin(ratings[a], ratings[b]);
      return {
        a,
        b,
        probability,
        winRateA: Number((probability * 100).toFixed(1)),
        winRateB: Number(((1 - probability) * 100).toFixed(1)),
      };
    }),
  };
}

/** Bind-safe optional integer; booleans/objects/NaN become null, never throw. */
function optionalIntOrNull(value, min, max) {
  if (typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isInteger(num) && num >= min && num <= max ? num : null;
}

/** Bind-safe optional rate in 0..100; non-finite input becomes null. */
function optionalRateOrNull(value) {
  if (typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 && num <= 100 ? num : null;
}

/**
 * Season Pokemon rows come from the raw pre-validation payload, so every
 * field is re-checked here before persistence: rows with an unusable slot
 * are dropped silently (misrecognized OCR data must not be stored as
 * confirmed), remaining fields degrade to NULL instead of throwing bind or
 * NOT NULL errors inside the batch transaction.
 */
function sanitizeSeasonPokemon(rows) {
  if (!Array.isArray(rows)) return [];
  const sanitized = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const slot = optionalIntOrNull(row.slot, 1, 99);
    if (slot === null) continue;
    const rawName = row.pokemonName ?? row.name;
    sanitized.push({
      slot,
      pokemonName:
        typeof rawName === 'string' ? rawName.trim().slice(0, 50) || null : null,
      games: optionalIntOrNull(row.games, 0, 100000000),
      winRate: optionalRateOrNull(row.winRate),
    });
    if (sanitized.length >= SEASON_POKEMON_MAX_ROWS) break;
  }
  return sanitized;
}

/** Cap client-supplied history length; keep null semantics when absent. */
function sanitizeMatchHistory(rows) {
  return Array.isArray(rows) ? rows.slice(0, MATCH_HISTORY_MAX_ENTRIES) : null;
}

/** Fingerprints must be plain strings so binds and dedupe stay safe. */
function sanitizeFingerprint(value) {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, FINGERPRINT_MAX_LENGTH)
    : null;
}

/**
 * Build the preview payload for pasted text or raw entries.
 * Pure function of (db, body) - covered by tests without HTTP.
 */
export function buildPreview(db, body = {}) {
  let entries = [];
  const parserErrors = [];
  let format = null;
  // Rows arrive either as plain entry objects or as {index, data} pairs whose
  // indices are non-contiguous after the client excluded rows in the preview UI.
  // Optional per-row `meta` (OCR supplements) rides along outside the validated
  // payload: it is echoed back verbatim on the preview entry but never fed into
  // validation, which ignores unknown keys anyway.
  let providedIndices = null;
  let providedMetas = null;

  if (Array.isArray(body.entries)) {
    const normalized = body.entries
      .filter((e) => e !== null && typeof e === 'object')
      .map((entry, position) => ({
        data:
          entry.data !== null && typeof entry.data === 'object' && !Array.isArray(entry.data)
            ? entry.data
            : entry,
        index: Number.isInteger(entry.index) ? entry.index : position,
        meta:
          entry.meta !== null && typeof entry.meta === 'object' && !Array.isArray(entry.meta)
            ? entry.meta
            : null,
      }));
    entries = normalized.map((n) => n.data);
    providedIndices = normalized.map((n) => n.index);
    providedMetas = normalized.map((n) => n.meta);
  } else {
    const parsed = parseBulkEntries(body.text ?? '', body.format ?? 'auto');
    entries = parsed.entries;
    parserErrors.push(...parsed.errors);
    format = parsed.format;
  }

  const { results, conflicts } = validateBatch(entries);
  const source = STAT_SOURCES.includes(body.source) ? body.source : 'manual';
  // Duplicate row indices would make the server mix up validated data between
  // rows; surface them as batch-level conflicts in the preview as well.
  if (providedIndices) {
    const seen = new Map();
    for (const index of providedIndices) {
      seen.set(index, (seen.get(index) ?? 0) + 1);
    }
    for (const [index, count] of seen) {
      if (count > 1) {
        conflicts.push({
          type: 'duplicate-index',
          indices: providedIndices
            .map((value, position) => (value === index ? position : null))
            .filter((value) => value !== null),
          message: `行index ${index} がバッチ内で重複しています(${count}件)`,
        });
      }
    }
  }
  const enriched = results.map((result) => {
    const candidates =
      result.data && result.data.name
        ? findPlayerCandidates(db, {
            discordUserId: result.data.discordUserId,
            uid: result.data.uid,
            name: result.data.name,
          })
        : [];
    const suggestion = decideResolution(candidates);
    const exact = candidates.filter((candidate) => candidate.matchTypes.includes('exact-name'));
    const ocrExact = source === 'ocr' && exact.length === 1 ? exact[0] : null;
    // results are order-aligned with the normalized entries, exactly like the
    // providedIndices mapping below.
    const meta = providedMetas ? providedMetas[result.index] : null;
    return {
      index: providedIndices ? providedIndices[result.index] : result.index,
      ok: result.ok,
      input: result.input,
      data: result.data,
      errors: result.errors,
      warnings: result.warnings,
      suggestions: result.suggestions,
      candidates: candidates.slice(0, 5).map(candidateView),
      suggestedResolution:
        ocrExact
          ? { action: 'update', playerId: ocrExact.id }
          : suggestion.action === 'update'
          ? { action: 'update', playerId: suggestion.playerId }
          : suggestion.action === 'confirm-update'
          ? { action: 'update', playerId: suggestion.playerId }
          : { action: 'create' },
      ...(ocrExact
        ? { ocrResolution: { action: 'update', playerId: ocrExact.id, reason: 'exact-name' } }
        : {}),
      ...(meta ? { meta } : {}),
    };
  });

  return {
    ok: enriched.length > 0 && enriched.every((e) => e.ok),
    format,
    source,
    parserErrors,
    conflicts,
    entries: enriched,
  };
}

/**
 * Register validated entries with per-entry resolutions.
 * The server always re-validates; client data is never trusted.
 *
 * Intended semantics:
 * - Per-row failures (invalid data, ambiguous or rejected resolutions) are
 *   collected in `failed`; valid rows are still committed. Partial success is
 *   intentional for admin bulk import.
 * - Unexpected exceptions (e.g. DB errors) roll back the ENTIRE batch
 *   (BEGIN/ROLLBACK) and propagate to the caller.
 */
export function registerPlayers(db, body = {}) {
  const source = STAT_SOURCES.includes(body.source) ? body.source : 'manual';
  const rows = Array.isArray(body.entries) ? body.entries : [];
  if (rows.length === 0) {
    return { registered: [], failed: [{ index: null, message: '登録対象がありません' }] };
  }

  // Batch structure check: duplicate indices must never reach registration.
  // They would let one row resolve to another row's validated data (silent
  // mis-registration), so the whole batch is rejected before BEGIN.
  const indexCounts = new Map();
  for (const row of rows) {
    const index = row?.index;
    if (Number.isInteger(index)) {
      indexCounts.set(index, (indexCounts.get(index) ?? 0) + 1);
    }
  }
  const duplicatedIndices = [...indexCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([index]) => index);
  if (duplicatedIndices.length > 0) {
    return {
      registered: [],
      failed: rows.map((row) => ({
        index: Number.isInteger(row?.index) ? row.index : null,
        name: row?.data?.name ?? null,
        message:
          row?.index !== null && duplicatedIndices.includes(row.index)
            ? `行index ${row.index} がバッチ内で重複しているため、このbatchは登録を中止しました`
            : '同一batch内に重複する行indexがあるため、このbatchは登録を中止しました',
      })),
    };
  }

  const preview = buildPreview(db, { source, entries: rows });
  const validByIndex = new Map(preview.entries.map((e) => [e.index, e]));

  const registered = [];
  const failed = [];
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const index = row?.index ?? null;
      if (index === null) {
        failed.push({
          index: null,
          name: row?.data?.name ?? null,
          message: '行のindexが指定されていないため登録できません',
        });
        continue;
      }
      const validated = validByIndex.get(index);
      if (!validated || !validated.ok || !validated.data?.name) {
        failed.push({
          index,
          name: row?.data?.name ?? null,
          message: validated
            ? `検証エラー: ${validated.errors.map((e) => e.message).join(' / ') || '不明なエラー'}`
            : '検証エラー: データが不正です',
        });
        continue;
      }

      // Candidates are recomputed once per row and used both for auto
      // resolution and to verify explicit update targets belong to this entry.
      const candidates = findPlayerCandidates(db, {
        discordUserId: validated.data.discordUserId,
        uid: validated.data.uid,
        name: validated.data.name,
      });
      const exactCandidates = candidates.filter((candidate) =>
        candidate.matchTypes.includes('exact-name')
      );

      if (source === 'ocr' && exactCandidates.length > 1) {
        failed.push({
          index,
          name: validated.data.name,
          message: 'OCRの完全一致名が複数あります。更新先を一意に確認してください',
        });
        continue;
      }

      // OCR exact-name rows are server-owned updates: a client cannot turn a
      // known player snapshot into a new players row by choosing "create".
      // Identity matches to another player still fail before this override.
      const ocrExactTarget = source === 'ocr' && exactCandidates.length === 1 ? exactCandidates[0] : null;
      if (ocrExactTarget) {
        const identityCollision = candidates.find(
          (candidate) =>
            candidate.id !== ocrExactTarget.id &&
            candidate.matchTypes.some((type) => type === 'discord-id' || type === 'uid')
        );
        if (identityCollision) {
          failed.push({
            index,
            name: validated.data.name,
            message: `既存プレイヤー ${identityCollision.unite_name}(id=${identityCollision.id}) とDiscord ID/UIDが衝突しています`,
          });
          continue;
        }
      }

      // Resolution must be an explicit create/update; ambiguous matches require human decision.
      let resolution = row.resolution;
      if (ocrExactTarget) resolution = { action: 'update', playerId: ocrExactTarget.id };
      if (
        !resolution ||
        (resolution.action !== 'create' &&
          !(resolution.action === 'update' && Number.isInteger(Number(resolution.playerId))))
      ) {
        const decision = decideResolution(candidates);
        if (decision.auto) {
          resolution =
            decision.action === 'update'
              ? { action: 'update', playerId: decision.playerId }
              : { action: 'create' };
        } else {
          failed.push({
            index,
            name: validated.data.name,
            message: '既存プレイヤー候補が複数あります。更新先を明示してください',
          });
          continue;
        }
      }

      if (resolution.action === 'update') {
        const targetId = Number(resolution.playerId);
        const target = getPlayer(db, targetId);
        if (!target) {
          failed.push({ index, name: validated.data.name, message: `更新先が存在しません(id=${resolution.playerId})` });
          continue;
        }
        if (!candidates.some((c) => c.id === targetId)) {
          failed.push({ index, name: validated.data.name, message: '指定された更新先は既存候補に含まれていません' });
          continue;
        }
      }

      // Identity keys (Discord ID / UID) are UNIQUE in the DB: a confident match
      // can never be registered as a separate new player. Fail the row before
      // INSERT instead of letting a constraint violation roll back the batch.
      // Exact-name-only matches may still intentionally create a new player.
      if (resolution.action === 'create') {
        const identityCollision = candidates.find((candidate) =>
          candidate.matchTypes.includes('discord-id') || candidate.matchTypes.includes('uid')
        );
        if (identityCollision) {
          failed.push({
            index,
            name: validated.data.name,
            message: `既存プレイヤー ${identityCollision.unite_name}(id=${identityCollision.id}) が Discord ID/UID で一致するため、別プレイヤーとして新規作成できません`,
          });
          continue;
        }
      }

      // Extended snapshot fields are NOT in validated.data: validateEntry()
      // whitelists its output (core/validation.js is owned elsewhere), so
      // fingerprint/seasonPokemon/matchHistory are read from supplemental
      // metadata instead of modifying the validator. OCR/import clients attach
      // a structured `meta` object per row ({fingerprint, seasonPokemon,
      // matchHistory}); legacy clients put these fields on the raw row/data
      // root. Structured meta wins per-field, legacy extraction stays as the
      // exact fallback so old payloads behave unchanged. Every field is
      // sanitized before persistence.
      const legacyData = row.data !== null && typeof row.data === 'object' ? row.data : null;
      const supplemental =
        row.meta !== null && typeof row.meta === 'object'
          ? row.meta
          : legacyData !== null &&
              legacyData.meta !== null &&
              typeof legacyData.meta === 'object'
            ? legacyData.meta
            : null;
      const result = registerEntry(db, validated, resolution, {
        source,
        raw: validated.input,
        fingerprint: sanitizeFingerprint(
          supplemental?.fingerprint ?? ((legacyData ? legacyData.fingerprint : null) ?? row.fingerprint)
        ),
        seasonPokemon: sanitizeSeasonPokemon(
          supplemental?.seasonPokemon ?? (legacyData ? legacyData.seasonPokemon : undefined)
        ),
        matchHistory: sanitizeMatchHistory(
          supplemental?.matchHistory ??
            (legacyData && Array.isArray(legacyData.matchHistory) ? legacyData.matchHistory : row.matchHistory)
        ),
      });
      registered.push({
        index,
        playerId: result.player.id,
        uniteName: result.player.unite_name,
        created: result.created,
        ...(result.skippedExternalStats ? { skippedExternalStats: true } : {}),
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { registered, failed };
}

export function createApiRouter(db, { voiceMover = null } = {}) {
  const router = Router();
  router.use(express.json());

  router.post('/api/import/preview', (req, res) => {
    try {
      res.json(buildPreview(db, req.body ?? {}));
    } catch (error) {
      res.status(400).json({ ok: false, parserErrors: [error.message], conflicts: [], entries: [] });
    }
  });

  router.post('/api/players/register', (req, res) => {
    try {
      const result = registerPlayers(db, req.body ?? {});
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/api/players', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const players = q ? searchPlayersByName(db, q) : [];
    res.json({
      players: players.map((p) => ({
        id: p.id,
        uniteName: p.unite_name,
        discordUserId: p.discord_user_id,
        mainRole: p.main_role,
      })),
    });
  });

  router.post('/api/teams/balance', (req, res) => {
    try {
      res.json(balanceRegisteredPlayers(db, req.body ?? {}));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/api/teams/state', (_req, res) => {
    try {
      res.json(hydrateTeamDiscordNames(db, readTeamBuilderState()));
    } catch (error) {
      res.status(error.status ?? 500).json({ error: error.message });
    }
  });

  router.put('/api/teams/state', (req, res) => {
    try {
      res.json(writeTeamBuilderState(req.body ?? {}));
    } catch (error) {
      res.status(error.status ?? 400).json({ error: error.message });
    }
  });

  router.delete('/api/teams/state', (_req, res) => {
    try {
      res.json(clearTeamBuilderState());
    } catch (error) {
      res.status(error.status ?? 500).json({ error: error.message });
    }
  });

  router.post('/api/teams/predict', (req, res) => {
    try {
      res.json(predictRegisteredTeams(db, req.body ?? {}));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/api/teams/start', async (req, res) => {
    try {
      const mover = voiceMover ?? createDiscordVoiceMover();
      res.json(await startTemporaryMatches(db, req.body ?? {}, mover));
    } catch (error) {
      res.status(error.status ?? 500).json({ error: error.message });
    }
  });

  router.post('/api/matches/preview', (req, res) => {
    try {
      res.json(previewMatch(db, req.body ?? {}));
    } catch (error) {
      res.status(400).json({ ok: false, errors: [{ field: null, message: error.message }] });
    }
  });

  const saveMatchHandler = (req, res) => {
    try {
      const result = saveMatch(db, req.body ?? {}, {
        applyRating: req.body?.applyRating === true,
      });
      res.json(result);
    } catch (error) {
      const status = error.status ?? 500;
      res.status(status).json({
        ok: false,
        error: error.message,
        ...(error.validationErrors ? { errors: error.validationErrors } : {}),
        ...(error.duplicateCandidates ? { duplicateCandidates: error.duplicateCandidates } : {}),
      });
    }
  };
  router.post('/api/matches/import', saveMatchHandler);
  router.post('/api/matches', saveMatchHandler);

  router.get('/api/matches', (req, res) => {
    res.json({ matches: listMatches(db, req.query.limit) });
  });

  router.get('/api/matches/:id', (req, res) => {
    const match = getMatch(db, req.params.id);
    if (!match) {
      res.status(404).json({ error: 'match not found' });
      return;
    }
    res.json({ match });
  });

  return router;
};
