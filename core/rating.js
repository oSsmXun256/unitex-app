/**
 * UniteX rating engine.
 *
 * Wraps `openskill` (Weng-Lin Bayesian approximation, the same family as
 * Microsoft TrueSkill; MIT license, actively maintained). All rating math is
 * isolated here so the engine can be swapped without touching bot/app code.
 *
 * Internal representation: mu / sigma (TrueSkill-style defaults).
 * User facing: "UniteX Rate" (scaled conservative estimate) + Confidence label,
 * so a brand-new player never sees a misleading near-zero number.
 */
import { rating, rate, ordinal, predictWin, predictDraw } from 'openskill';

export const RATING_CONFIG = Object.freeze({
  MU0: 25.0,
  SIGMA0: 25 / 3,
  BETA: 25 / 6,
  TAU: 25 / 300,
  /** Display Rate = DISPLAY_OFFSET + (mu - MU0) * DISPLAY_SCALE (mu only; sigma -> Confidence) */
  DISPLAY_OFFSET: 1000,
  DISPLAY_SCALE: 60,
});

export const CONFIDENCE = Object.freeze({
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
});

/** Thresholds for confidence labels. */
export const CONFIDENCE_RULES = Object.freeze({
  HIGH_GAMES: 15,
  HIGH_SIGMA: 4.0,
  MEDIUM_GAMES: 5,
  MEDIUM_SIGMA: 6.0,
});

/** @returns {{ mu: number, sigma: number }} default new-player rating */
export function createInitialRating() {
  return { mu: RATING_CONFIG.MU0, sigma: RATING_CONFIG.SIGMA0 };
}

/**
 * Update ratings for one match.
 * @param {Array<Array<{mu:number,sigma:number}>>} teams team -> players
 * @param {number[]} ranks rank per team (0 = winner; equal ranks = draw)
 * @returns {Array<Array<{mu:number,sigma:number}>>}
 */
export function rateTeams(teams, ranks) {
  if (!Array.isArray(teams) || teams.length < 2) {
    throw new Error('rateTeams requires at least 2 teams');
  }
  const effectiveRanks = ranks ?? teams.map((_, i) => i);
  if (effectiveRanks.length !== teams.length) {
    throw new Error('ranks length must match teams length');
  }
  return rate(teams, {
    rank: effectiveRanks,
    mu: RATING_CONFIG.MU0,
    sigma: RATING_CONFIG.SIGMA0,
    beta: RATING_CONFIG.BETA,
    tau: RATING_CONFIG.TAU,
  });
}

/**
 * Conservative internal estimate (mu - 3*sigma). Kept for diagnostics and
 * calibration analysis; NOT used for the user-facing display anymore.
 */
export function conservativeValue({ mu, sigma }) {
  return ordinal({ mu, sigma });
}

/**
 * User-facing UniteX Rate (mu-based).
 *   UniteX Rate = round(1000 + (mu - MU0) * 60)
 * sigma never enters the display: uncertainty is shown via Confidence only.
 * Because 3*SIGMA0 === MU0, every unplayed player (sigma === SIGMA0) renders
 * exactly the same value as the old mu-3sigma formula did, so profile-seeded
 * newcomers see no jump; only played players' displays change (and become
 * monotonic in mu: winners always go up, losers always go down).
 */
export function displayRate(ratingValue) {
  const value =
    RATING_CONFIG.DISPLAY_OFFSET + (ratingValue.mu - RATING_CONFIG.MU0) * RATING_CONFIG.DISPLAY_SCALE;
  return Math.round(value);
}

/**
 * @param {{ sigma:number }} ratingValue
 * @param {number} games number of UniteX matches recorded
 * @returns {'High'|'Medium'|'Low'}
 */
export function confidenceLabel(ratingValue, games) {
  const { sigma } = ratingValue;
  if (games >= CONFIDENCE_RULES.HIGH_GAMES && sigma <= CONFIDENCE_RULES.HIGH_SIGMA) {
    return CONFIDENCE.HIGH;
  }
  if (games >= CONFIDENCE_RULES.MEDIUM_GAMES && sigma <= CONFIDENCE_RULES.MEDIUM_SIGMA) {
    return CONFIDENCE.MEDIUM;
  }
  return CONFIDENCE.LOW;
}

/**
 * Balance quality of a proposed matchup, 0..1 (1 = perfectly even).
 * Defined as min/max of per-team win probabilities (see docs/team-builder.md).
 * Returns null when win probabilities are unavailable.
 * @param {Array<Array<{mu:number,sigma:number}>>} teams
 */
export function matchQuality(teams) {
  if (!Array.isArray(teams) || teams.length < 2) return null;
  const probs = predictWin(teams, {
    mu: RATING_CONFIG.MU0,
    sigma: RATING_CONFIG.SIGMA0,
    beta: RATING_CONFIG.BETA,
  });
  const max = Math.max(...probs);
  const min = Math.min(...probs);
  return max > 0 ? Math.min(1, min / max) : null;
}

/** Relative draw chance of a matchup (used as an auxiliary quality hint). */
export function drawProbability(teams) {
  return predictDraw(teams, {
    mu: RATING_CONFIG.MU0,
    sigma: RATING_CONFIG.SIGMA0,
    beta: RATING_CONFIG.BETA,
  });
}
