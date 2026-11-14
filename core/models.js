/**
 * Shared data model definitions and small normalization helpers.
 *
 * Player data is separated into three layers (see docs/rating-system.md):
 *   1. Identity        - who the player is (internal id, Discord ID, UNITE name, UID)
 *   2. External Stats  - observed Pokémon UNITE stats (rank, rating, win rate, battles)
 *   3. UniteX Rating   - internal TrueSkill-style rating (mu / sigma / display rate)
 *
 * External stats never feed directly into strength values; they only seed the
 * initial rating (core/initial-rating.js) and are displayed for reference.
 */

export const ROLES = Object.freeze([
  'Attacker',
  'Speedster',
  'All-Rounder',
  'Defender',
  'Supporter',
]);

/**
 * Canonical rank tiers (spec v2). Beginner..Ultra carry Classes 5 (lowest) ..
 * 1 (highest), Master is 0..999 MP, Legend is >= 1000 MP.
 * Constants/logic live in core/rank-model.js (RANK_CLASS_MIN/MAX etc.).
 */
export const RANKS = Object.freeze([
  'Beginner',
  'Great',
  'Expert',
  'Veteran',
  'Ultra',
  'Master',
  'Legend',
]);

/** @typedef {'Beginner'|'Great'|'Expert'|'Veteran'|'Ultra'|'Master'|'Legend'} RankName */
/** @typedef {'Attacker'|'Speedster'|'All-Rounder'|'Defender'|'Supporter'} RoleName */

/**
 * @typedef {Object} PlayerIdentity
 * @property {number|null} id
 * @property {string|null} discordUserId
 * @property {string|null} uid
 * @property {string} uniteName
 * @property {RoleName|null} mainRole
 */

/**
 * @typedef {Object} ExternalStatsEntry
 * @property {RankName|null} rank
 * @property {number|null} rankClass       Class 1-5, Beginner..Ultra only (null for Master/Legend)
 * @property {number|null} rating    Master/Legend MP shown in game
 * @property {number|null} rankPoints      v2 alias kept identical to rating
 * @property {RankName|null} peakRank      all-time peak rank
 * @property {number|null} peakRankClass
 * @property {number|null} peakRankPoints
 * @property {number|null} winRate   percent, 0-100
 * @property {number|null} battles
 * @property {number|null} mvpRate   percent, 0-100
 * @property {number|null} wins
 * @property {number|null} losses
 * @property {number|null} mvps
 * @property {number|null} knockouts
 * @property {number|null} score
 * @property {number|null} streakCurrent
 * @property {number|null} streakLoss
 * @property {number|null} streakBest
 * @property {string|null} guild
 * @property {string|null} favoritePokemon
 * @property {string} observedAt     ISO timestamp
 */

/**
 * @typedef {Object} UniteXRatingValue
 * @property {number} mu
 * @property {number} sigma
 * @property {number} games
 */

/**
 * Trim and collapse inner whitespace of a player name.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeName(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
}

/**
 * Case-insensitive canonical form used for duplicate detection.
 * @param {string} value
 * @returns {string}
 */
export function canonicalName(value) {
  return normalizeName(value).toLowerCase();
}
