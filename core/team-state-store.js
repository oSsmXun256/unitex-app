import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEAM_BUILDER_STATE_PATH = path.join(ROOT, 'data', 'team-builder-state.json');
const STATE_VERSION = 1;
const STATE_ERROR_MESSAGE = 'Team Builderの保存データが壊れています。Resetで削除してください';

function stateError(message, cause = null) {
  const error = new Error(message);
  error.status = 500;
  if (cause) error.cause = cause;
  return error;
}

function invalidState() {
  throw stateError(STATE_ERROR_MESSAGE);
}

export function emptyTeamBuilderState() {
  return {
    version: STATE_VERSION,
    updatedAt: null,
    form: null,
    candidates: [],
    pairingsByCandidate: [],
  };
}

function validateState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw stateError('Team Builderの保存データが不正です。Resetで削除してください');
  }
  if (value.version !== STATE_VERSION) {
    throw stateError('Team Builderの保存データのバージョンが対応していません。Resetで削除してください');
  }
  if (!Array.isArray(value.candidates) || !Array.isArray(value.pairingsByCandidate)) {
    throw stateError('Team Builderの保存データが壊れています。Resetで削除してください');
  }
  if (value.pairingsByCandidate.length !== value.candidates.length) {
    throw stateError('Team Builderの保存データが壊れています。Resetで削除してください');
  }
  if (value.candidates.length > 10 || value.pairingsByCandidate.length > 10) {
    throw stateError('Team Builderの保存データが大きすぎます。Resetで削除してください');
  }
  if (value.form !== null && (typeof value.form !== 'object' || Array.isArray(value.form))) invalidState();
  if (value.form !== null) {
    if (!Array.isArray(value.form.playerIds)) invalidState();
    const formPlayerIds = value.form.playerIds;
    if (formPlayerIds.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(formPlayerIds).size !== formPlayerIds.length) {
      invalidState();
    }
    if (value.form.preferences !== undefined && (typeof value.form.preferences !== 'object' || Array.isArray(value.form.preferences) || value.form.preferences === null)) {
      invalidState();
    }
    for (const [rawId, preferences] of Object.entries(value.form.preferences ?? {})) {
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id < 1 || !formPlayerIds.includes(id) || !preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
        invalidState();
      }
      if (Object.keys(preferences).some((key) => !['firstLane', 'secondLane', 'role'].includes(key))) invalidState();
      if (Object.values(preferences).some((item) => item !== null && typeof item !== 'string')) invalidState();
    }
  }
  for (const candidate of value.candidates) {
    if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.teams) || candidate.teams.length < 2) {
      invalidState();
    }
    const candidatePlayerIds = new Set();
    for (const team of candidate.teams) {
      if (!team || typeof team !== 'object' || !Array.isArray(team.players) || team.players.length === 0) {
        invalidState();
      }
      for (const player of team.players) {
        if (!player || !Number.isSafeInteger(player.id) || player.id < 1) {
          invalidState();
        }
        if (candidatePlayerIds.has(player.id)) invalidState();
        candidatePlayerIds.add(player.id);
      }
    }
    if (candidate.predictions !== undefined && !Array.isArray(candidate.predictions)) invalidState();
    for (const prediction of candidate.predictions ?? []) {
      if (!prediction || typeof prediction !== 'object' || Array.isArray(prediction)) invalidState();
      if (!Number.isInteger(prediction.a) || !Number.isInteger(prediction.b) || prediction.a < 0 || prediction.b < 0 || prediction.a >= candidate.teams.length || prediction.b >= candidate.teams.length || prediction.a === prediction.b) invalidState();
      if (![prediction.probability, prediction.winRateA, prediction.winRateB].every((item) => typeof item === 'number' && Number.isFinite(item))) invalidState();
    }
  }
  for (let index = 0; index < value.pairingsByCandidate.length; index += 1) {
    const pairings = value.pairingsByCandidate[index];
    if (!Array.isArray(pairings)) {
      invalidState();
    }
    const candidate = value.candidates[index];
    const seen = new Set();
    const usedTeams = new Set();
    for (const pair of pairings) {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((item) => Number.isInteger(item))) invalidState();
      const [a, b] = pair;
      if (a < 0 || b < 0 || a >= candidate.teams.length || b >= candidate.teams.length || a === b) invalidState();
      const normalized = [Math.min(a, b), Math.max(a, b)];
      const key = normalized.join(':');
      if (seen.has(key) || usedTeams.has(normalized[0]) || usedTeams.has(normalized[1])) invalidState();
      seen.add(key);
      usedTeams.add(normalized[0]);
      usedTeams.add(normalized[1]);
    }
  }
  const { version, updatedAt, form, candidates, pairingsByCandidate } = value;
  return { version, updatedAt, form, candidates, pairingsByCandidate };
}

export function readTeamBuilderState(statePath = TEAM_BUILDER_STATE_PATH) {
  let text;
  try {
    text = fs.readFileSync(statePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyTeamBuilderState();
    throw stateError('Team Builderの保存データを読み込めません', error);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw stateError('Team Builderの保存データが壊れています。Resetで削除してください', error);
  }
  return validateState(value);
}

export function writeTeamBuilderState(value, statePath = TEAM_BUILDER_STATE_PATH) {
  const state = validateState(value);
  const updatedAt = new Date().toISOString();
  const serialized = JSON.stringify(
    { ...state, updatedAt },
    null,
    2
  );
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tempPath = `${statePath}.tmp`;
    fs.writeFileSync(tempPath, `${serialized}\n`, 'utf8');
    fs.renameSync(tempPath, statePath);
  } catch (error) {
    throw stateError('Team Builderの保存データを書き込めません', error);
  }
  return { ...state, updatedAt };
}

export function clearTeamBuilderState(statePath = TEAM_BUILDER_STATE_PATH) {
  try {
    fs.unlinkSync(statePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw stateError('Team Builderの保存データを削除できません', error);
  }
  return emptyTeamBuilderState();
}
