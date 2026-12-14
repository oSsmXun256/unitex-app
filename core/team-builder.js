/**
 * Team builder v2: splits N players into K balanced teams of arbitrary size.
 *
 * Strategy selection:
 * - Small combinatorics -> exhaustive enumeration with symmetry breaking
 *   (exact optimum under the objective below). This path ignores
 *   options.timeLimitMs entirely; its runtime is bounded instead by
 *   EXACT_PARTITION_LIMIT.
 * - Larger cases -> multi-start snake/greedy draft + steepest-descent local
 *   search over pairwise swaps and 3-way rotations (seeded). Determinism for
 *   a fixed seed holds only while the time-limit deadline is not hit: a run
 *   under heavy load may truncate the attempt loop at a different point and
 *   return a different (still valid) partition.
 *
 * Objective (v2), minimized LEXICOGRAPHICALLY in two cooperating mechanisms:
 *   1. fairness (primary): TRUE probability-space worstPairDeviation,
 *          i.e. max over team pairs of |P(i beats j) - 0.5| where P comes
 *          straight from pairwisePredictWin (openskill predictWin replica).
 *   2. secondary: MU_SPREAD_WEIGHT  * muSpreadTerm
 *               + UNCERTAINTY_WEIGHT* uncertaintyTerm
 *               + ROLE_WEIGHT       * roleTerm
 *   MOVE ACCEPTANCE (steepest descent, rotations) uses the STRICT comparator
 *   betterThan(): a move must lower fairness beyond FAIRNESS_TIE_EPS, or tie
 *   it within FAIRNESS_TIE_EPS and strictly lower the secondary sum. Fairness
 *   therefore cannot drift upward along a descent, unlike the retired
 *   FAIRNESS_EPS-banded acceptance whose in-band slack was non-transitive
 *   (A < B < C < A) and let the scan order pull results away from the global
 *   optimum. Priorities stay hard-ordered: fairness > mu spread >
 *   uncertainty > roles — a ROLE_WEIGHT-sized role gain can never buy a real
 *   fairness loss.
 *   FINAL SELECTION among near-tied solutions is canonical and order-
 *   independent via selectWithinFairnessBand(): minimize secondary inside one
 *   TEAM_BUILDER_CONFIG.FAIRNESS_EPS band around the GLOBAL minimum fairness
 *   (tie-break lower fairness, then earliest index). Both the exact enumerator
 *   (streamed running-band reduction) and the multi-start heuristic (per-
 *   attempt optima) feed it. meta.scoreParts reports both parts of the chosen
 *   solution.
 *
 * - worstPairDeviation (primary, always active):
 *     max over all K(K-1)/2 ordered-once team pairs of |P(i beats j) - 0.5|,
 *     where P is a faithful inline replication of openskill `predictWin`
 *     restricted to one pair (see pairwisePredictWin). Unequal team sizes are
 *     handled naturally: openskill aggregates each team by SUM of mu and SUM
 *     of sigma^2, so a bigger team is simply stronger in expectation.
 * - muSpreadTerm (balanceRating): (maxAvgMu - minAvgMu) / |overallAvgMu|
 *   -> relative imbalance, ~0..1 for sane inputs (falls back to the raw
 *   spread when the overall average is 0 to avoid division by zero).
 * - uncertaintyTerm (balanceUncertainty): team aggregate sigma is
 *   sqrt(sum of member sigma^2) (openskill's own team aggregation); term =
 *   (max - min) / mean of these aggregates -> ~0..1 relative spread.
 *   Missing sigma falls back to RATING_CONFIG.SIGMA0 (same fallback the
 *   quality computation uses).
 * - roleTerm (balanceRoles): sum over declared roles of
 *   (maxCount - minCount) across teams, divided by playersPerTeam (= N/K),
 *   so one missing-role unit costs roughly (1/team size) on the 0..1 scale.
 *   Roles absent/falsy are not counted (unchanged v1 behavior).
 *
 * Rating logic itself lives in core/rating.js; this module only balances.
 */
import { RATING_CONFIG, matchQuality } from './rating.js';

export const DEFAULT_TEAM_SIZE = 5;

/** Supported lane preferences for the 5-player Pokémon UNITE layout. */
export const TEAM_LANES = Object.freeze(['top', 'central', 'bottom']);
export const TEAM_LANE_CAPACITY = Object.freeze({ top: 2, central: 1, bottom: 2 });

/** Preferred lane cost is a secondary objective only; fairness remains primary. */
export const LANE_PREFERENCE_COST = Object.freeze({ first: 0, second: 1, open: 1, other: 2 });

/**
 * Fallback strength when a player has no rating/mu.
 *
 * @deprecated Legacy export name from the display-rate era (was 1500). The
 * value now lives in the INTERNAL MU DOMAIN: RATING_CONFIG.MU0, so an
 * unregistered participant enters as the internal unknown-player rating
 * {mu: MU0, sigma: SIGMA0} instead of towering over every rated player by
 * orders of magnitude. Kept exported SOLELY so existing imports keep
 * resolving — never compare it against display rates; new code should import
 * RATING_CONFIG.MU0 directly.
 */
export const DEFAULT_STRENGTH = RATING_CONFIG.MU0;

/** Above this estimated partition count the builder switches to heuristic search. */
export const EXACT_PARTITION_LIMIT = 200_000;

/**
 * v2 objective weights. Scale honesty: each secondary term is normalized to
 * roughly 0..1, and since the primary term is now the true probability-space
 * worstPairDeviation (bounded 0..0.5), the raw weights are at least order-
 * comparable joint tuning constants of the search comparator.
 */
export const TEAM_BUILDER_CONFIG = Object.freeze({
  /** weight of worstPairDeviation, the primary fairness term (always on) */
  FAIRNESS_WEIGHT: 1.0,
  /** weight of (maxAvgMu-minAvgMu)/|overallAvgMu| */
  MU_SPREAD_WEIGHT: 0.02,
  /** weight of aggregate-sigma (max-min)/mean spread */
  UNCERTAINTY_WEIGHT: 0.01,
  /** weight of sum_role(maxCount-minCount) / playersPerTeam */
  ROLE_WEIGHT: 0.5,
  /** weight of normalized minimum lane-preference penalty for 5-player teams */
  LANE_WEIGHT: 0.5,
  /**
   * Width of the FINAL selection band (selectWithinFairnessBand): solutions
   * whose fairness sits within this distance of the global minimum count as
   * tied, and the smallest secondary sum among them wins. NOT used for move
   * acceptance anymore — the search comparator's tie threshold is the much
   * tighter internal FAIRNESS_TIE_EPS below.
   * Units: PROBABILITY space (the fairness term is the true worstPairDeviation).
   */
  FAIRNESS_EPS: 1e-3,
  /**
   * default options.rerollTolerance, ENFORCED by buildTeams: a rerolled
   * (non-excluded) solution is accepted only when its fairness is within
   * this distance of the unrestricted best; otherwise the call rejects with
   * meta.rerollRejected=true instead of returning a degraded match.
   * Units: PROBABILITY space — max |predictWin(pair) - 0.5| over team pairs,
   * the same scale as meta.fairness / overall.worstPairDeviation /
   * meta.scoreParts.fairness.
   */
  REROLL_TOLERANCE: 0.02,
});

/**
 * Strict-improvement threshold of the move-acceptance comparator (betterThan):
 * a candidate must beat the incumbent fairness by MORE than this to count as
 * a fairness win; smaller gaps count as ties broken by the secondary sum
 * alone. Deliberately float-noise-tiny so accepted moves keep fairness
 * effectively monotonically non-increasing — the retired FAIRNESS_EPS-banded
 * acceptance let solutions creep upward inside its wide band, which made the
 * comparator non-transitive and final results scan-order-dependent.
 */
const FAIRNESS_TIE_EPS = 1e-12;

/**
 * @deprecated Legacy weight view kept for backward compatibility (old keys).
 * Scoring itself is driven exclusively by TEAM_BUILDER_CONFIG; this alias is
 * only echoed in meta.weights so existing consumers keep rendering.
 */
export const DEFAULT_WEIGHTS = Object.freeze({
  rating: TEAM_BUILDER_CONFIG.FAIRNESS_WEIGHT,
  uncertainty: TEAM_BUILDER_CONFIG.UNCERTAINTY_WEIGHT,
  roles: TEAM_BUILDER_CONFIG.ROLE_WEIGHT,
});

// ---------------------------------------------------------------------------
// Faithful replication of openskill's pairwise win probability.
//
// Mirrored sources (openskill@5.0.1):
// - dist/predict-win.js L113-124: for each pair (i,j)
//     p = phiMajor((muA - muB) / Math.sqrt(n * BETASQ + sigmaSqA + sigmaSqB))
//   accumulated into wins[i] += p, wins[j] += 1-p, finally divided by
//   denom = n(n-1)/2.  For exactly two teams denom = 1, so the pairwise
//   probability IS the raw p above with n = 2.
// - dist/predict-win.js L46-59 (util.teamRating, BALANCE=false default):
//   team mu = sum of member mu, team sigSq = sum of member sigma^2.
// - dist/predict-win.js L92-97 (src/statistics.ts):
//   SQRT_2 = Math.sqrt(2); phiMajor = x => 0.5 * (1 + erf(x / SQRT_2)).
// ---------------------------------------------------------------------------

const SQRT_2 = Math.sqrt(2);
const ONE_OVER_SQRT_PI = 1 / Math.sqrt(Math.PI);

/**
 * Error function, replicated to ~1e-15 absolute accuracy so phiMajorCDF
 * matches openskill's @stdlib erf within double precision noise.
 *
 * Uses the cancellation-free (all-positive-terms) series obtained by the
 * Kummer transform of the Maclaurin series:
 *   erf(x) = (2x/sqrt(pi)) * exp(-x^2) * sum_{n>=0} (2x^2)^n / (2n+1)!!
 * |x| >= 6 short-circuits to +-1: erfc(6) ~ 2.2e-17, far below double
 * resolution of phiMajorCDF, so the rounded results are bit-identical anyway.
 */
function erf(x) {
  if (x >= 6) return 1;
  if (x <= -6) return -1;
  const ax = x < 0 ? -x : x;
  const q = 2 * ax * ax;
  let term = 1;
  let sum = 1;
  for (let n = 1; n <= 200; n += 1) {
    term *= q / (2 * n + 1);
    sum += term;
    if (term <= 1e-18 * sum) break;
  }
  const value = 2 * ax * ONE_OVER_SQRT_PI * Math.exp(-ax * ax) * sum;
  return x < 0 ? -value : value;
}

/** Normal CDF, mirroring openskill src/statistics.ts phiMajor. */
function phiMajorCDF(x) {
  return 0.5 * (1 + erf(x / SQRT_2));
}

/**
 * Probability that teamA beats teamB, identical (within 1e-9, in practice
 * ~1e-15) to `predictWin([teamA, teamB], {mu, sigma, beta})` from openskill
 * with constants taken from core/rating.js RATING_CONFIG.
 *
 * @param {Array<{mu:number,sigma:number}>} teamA
 * @param {Array<{mu:number,sigma:number}>} teamB
 * @returns {number} P(teamA wins) in (0,1)
 */
export function pairwisePredictWin(teamA, teamB) {
  let muA = 0;
  let sigSqA = 0;
  for (const r of teamA) {
    muA += r.mu;
    sigSqA += r.sigma * r.sigma;
  }
  let muB = 0;
  let sigSqB = 0;
  for (const r of teamB) {
    muB += r.mu;
    sigSqB += r.sigma * r.sigma;
  }
  const betasq = RATING_CONFIG.BETA ** 2;
  // predict-win.js L117 with n = 2 (denominator n(n-1)/2 = 1 for two teams)
  return phiMajorCDF((muA - muB) / Math.sqrt(2 * betasq + sigSqA + sigSqB));
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function factorial(n) {
  let result = 1;
  for (let i = 2; i <= n; i += 1) result *= i;
  return result;
}

export function combinations(n, k) {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - k + i)) / i;
  return Math.round(result);
}

/**
 * Number of distinct (unlabeled) partitions for the given team sizes.
 */
export function estimatePartitionCount(sizes) {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  // factorial overflows double precision to Infinity once the argument exceeds
  // ~170 (171! > Number.MAX_VALUE). Short-circuit to Infinity so callers get a
  // clean "uncountable -> use heuristic" signal instead of Infinity/Infinity
  // NaN leakage from dividing two overflowed factorials.
  if (total > 170) return Infinity;
  let count = factorial(total);
  for (const size of sizes) count /= factorial(size);
  const sizeGroups = new Map();
  for (const size of sizes) sizeGroups.set(size, (sizeGroups.get(size) ?? 0) + 1);
  for (const occurrences of sizeGroups.values()) count /= factorial(occurrences);
  return Math.round(count);
}

function normalizeLane(value, index, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !TEAM_LANES.includes(value)) {
    throw new Error(`players[${index}].preferences.${field} はtop/central/bottomのいずれかにしてください`);
  }
  return value;
}

function normalizePreferences(raw, index) {
  const input = raw.preferences;
  if (input === undefined || input === null) {
    return { firstLane: null, secondLane: null, role: null, roleSpecified: false };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`players[${index}].preferences はオブジェクトにしてください`);
  }
  const firstLane = normalizeLane(input.firstLane, index, 'firstLane');
  const secondLane = normalizeLane(input.secondLane, index, 'secondLane');
  if (firstLane !== null && firstLane === secondLane) {
    throw new Error(`players[${index}].preferences の第1希望と第2希望は別レーンにしてください`);
  }
  const roleSpecified = Object.prototype.hasOwnProperty.call(input, 'role');
  const role = roleSpecified && input.role !== null && input.role !== ''
    ? String(input.role)
    : null;
  return { firstLane, secondLane, role, roleSpecified };
}

function normalizePlayers(players) {
  if (!Array.isArray(players) || players.length === 0) {
    throw new Error('players は1人以上の配列にしてください');
  }

  const seenKeys = new Map();

  const normalized = players.map((raw, index) => {
    if (raw === null || typeof raw !== 'object') {
      throw new Error(`players[${index}] はオブジェクトにしてください`);
    }
    const name = String(raw.name ?? raw.id ?? '').trim();
    if (!name) throw new Error(`players[${index}] に name または id が必要です`);
    const preferences = normalizePreferences(raw, index);

    // STABLE IDENTITY: an explicit id pins the player's key, so two entries
    // sharing a display name but carrying different ids are DISTINCT players
    // (balanced as such). Only id-less players fall back to their canonical
    // (lowercased) name under the 'n:' namespace. The 'i:' prefix keeps
    // explicit id keys and name keys disjoint (an id can never collide with a name).
    const stableId =
      typeof raw.id === 'string' || typeof raw.id === 'number' ? String(raw.id).trim() : null;
    const key = stableId ? `i:${stableId}` : `n:${name.toLowerCase()}`;
    if (seenKeys.has(key)) {
      throw new Error(
        `プレイヤーが重複しています: ${stableId ? `id=${raw.id}` : `名前=${name}`}`
      );
    }
    seenKeys.set(key, index);

    // MIXED-SCALE GUARD: mu and legacy plain ratings live on different scales
    // (internal mu domain vs display-rate scale). A roster mixing at least one
    // mu carrier with at least one rating-only entry would silently compare
    // incomparable numbers, so it is rejected outright. Rating-only input is
    // rejected too: display-rate values cannot be used as internal mu.
    const hasMu = raw.mu !== null && raw.mu !== undefined;
    const hasRating = raw.rating !== null && raw.rating !== undefined;
    for (const [field, value] of [
      ['mu', raw.mu],
      ['rating', raw.rating],
      ['sigma', raw.sigma],
    ]) {
      if (
        value !== null &&
        value !== undefined &&
        (typeof value !== 'number' || !Number.isFinite(value) || (field === 'sigma' && value < 0))
      ) {
        throw new Error(
          `players[${index}].${field} は有限な${field === 'sigma' ? '0以上の' : ''}数値にしてください`
        );
      }
    }
    if (!hasMu && hasRating) {
      throw new Error('ratingのみの入力は受け付けません。内部レートのmuを指定してください');
    }

    // UniteX internal rating (mu) always wins when present. A fully
    // unregistered participant enters as the internal unknown-player rating
    // {mu: MU0, sigma: SIGMA0} — NOT as a 1500-scale display rate that would
    // make them the strongest player in the lobby by orders of magnitude.
    const strength = hasMu ? raw.mu : DEFAULT_STRENGTH;
    // effMu is the mu fed to the openskill-style aggregation. It equals
    // `strength` by construction (strength = mu ?? MU0); within one roster the
    // scale is homogeneous by the guard above, so effMu values are mutually
    // comparable. Unknown players are neutral in mu space with sigma = SIGMA0
    // (same fallback the quality computation uses).
    const sigma = raw.sigma ?? null;
    const effSigma = sigma ?? RATING_CONFIG.SIGMA0;
    return {
      key: key,
      source: raw,
      id: stableId,
      name,
      strength,
      effMu: strength,
      sigma,
      effSigma,
      effSigSq: effSigma * effSigma,
      mu: hasMu ? raw.mu : null,
      role: preferences.roleSpecified
        ? preferences.role
        : raw.role
          ? String(raw.role)
          : null,
      preferences: Object.freeze({
        firstLane: preferences.firstLane,
        secondLane: preferences.secondLane,
      }),
    };
  });

  return normalized;
}

/**
 * Resolve team sizes from options + player count.
 * - teamCount given        -> teams as even as possible, capped by teamSize when given.
 * - only teamSize given    -> full chunks plus a smaller remainder chunk.
 * - neither                -> near-square split around DEFAULT_TEAM_SIZE
 *                             (10 -> [5,5], 12 -> [6,6], 15 -> [5,5,5], 20 -> [5,5,5,5]).
 * mode:'tournament' presets teamSize=5 ONLY when neither teamCount nor
 * teamSize is explicitly passed (explicit arguments always win).
 */
export function resolveTeamSizes(playerCount, options = {}) {
  const { teamCount, teamSize } = options;
  if (teamCount !== undefined && (!Number.isInteger(teamCount) || teamCount < 1)) {
    throw new Error('teamCount は1以上の整数にしてください');
  }
  if (teamSize !== undefined && (!Number.isInteger(teamSize) || teamSize < 1)) {
    throw new Error('teamSize は1以上の整数にしてください');
  }
  if (teamCount && playerCount < teamCount) {
    throw new Error(
      `プレイヤー数(${playerCount})が teamCount(${teamCount})より少ないため、全チームに1人も配れません`
    );
  }

  if (teamCount) {
    const base = Math.floor(playerCount / teamCount);
    const remainder = playerCount % teamCount;
    const sizes = Array.from({ length: teamCount }, (_, i) => base + (i < remainder ? 1 : 0));
    if (teamSize && sizes[0] > teamSize) {
      throw new Error(
        `${playerCount}人を${teamCount}チームに分けると1チーム ${sizes[0]} 人になり、teamSize(${teamSize})を超えます。teamSizeを見直してください`
      );
    }
    return sizes.sort((a, b) => b - a);
  }

  if (teamSize !== undefined) {
    const size = teamSize;
    const full = Math.floor(playerCount / size);
    const rest = playerCount % size;
    if (full === 0) return [playerCount];
    const chunkSizes = Array.from({ length: full }, () => size);
    if (rest > 0) chunkSizes.push(rest);
    return chunkSizes.sort((a, b) => b - a);
  }

  // Neither given: near-square split around DEFAULT_TEAM_SIZE.
  // 10 -> [5,5], 12 -> [6,6], 15 -> [5,5,5], 20 -> [5,5,5,5].
  // Splitting is the point of this tool, so prefer at least 2 teams.
  let teamCountAuto = Math.max(1, Math.round(playerCount / DEFAULT_TEAM_SIZE));
  if (playerCount >= 2) teamCountAuto = Math.max(2, teamCountAuto);
  const base = Math.floor(playerCount / teamCountAuto);
  const remainder = playerCount % teamCountAuto;
  return Array.from({ length: teamCountAuto }, (_, i) =>
    base + (i < remainder ? 1 : 0)
  ).sort((a, b) => b - a);
}

// ---------------------------------------------------------------------------
// Constraints
// ---------------------------------------------------------------------------

/**
 * Delimiter-safe encoding for keys embedded in composite strings (partition
 * signatures, mustSeparate edge keys). Encodes the join separators (',', '|')
 * plus the escape char '%' itself, so two DIFFERENT keys can never render as
 * the same component and joined composites stay unambiguously parseable —
 * names like "a,b" vs "a" + "b,c" used to collide inside
 * partitionSignature's ','/'|' joins.
 */
function encodeKey(key) {
  return String(key)
    .replace(/%/g, '%25')
    .replace(/,/g, '%2C')
    .replace(/\|/g, '%7C');
}

/** Undirected edge key for a must-separate pair. */
function edgeKey(keyA, keyB) {
  const a = encodeKey(keyA);
  const b = encodeKey(keyB);
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Canonical partition signature used by options.excludePartitions:
 * each team's player keys delimiter-encoded (see encodeKey), sorted and
 * joined with ',', then the team strings sorted lexicographically and
 * joined with '|'.
 * Example 5v5 (id-less players "p00".."p09"):
 * "n:p00,n:p02,n:p04,n:p06,n:p08|n:p01,n:p03,n:p05,n:p07,n:p09"
 */
export function partitionSignature(groups) {
  return groups
    .map((group) => group.map((p) => encodeKey(p.key)).sort().join(','))
    .sort()
    .join('|');
}

function canJoinTeam(members, player, sepSet) {
  for (const m of members) {
    if (sepSet.has(edgeKey(m.key, player.key))) return false;
  }
  return true;
}

/** Like canJoinTeam but `leaver` is about to leave `members`, freeing its slot. */
function canJoinTeamExcept(members, leaver, incoming, sepSet) {
  for (const m of members) {
    if (m === leaver) continue;
    if (sepSet.has(edgeKey(m.key, incoming.key))) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Objective
// ---------------------------------------------------------------------------

/**
 * Per-team incremental aggregates (mirrors openskill teamRating reduction:
 * muSum = Σμ, sigSqSum = Σσ²) plus bookkeeping for outputs/secondary terms.
 */
function createTeamStates(groupCount) {
  return Array.from({ length: groupCount }, () => ({
    size: 0,
    muSum: 0,
    sigSqSum: 0,
    roleCounts: new Map(),
    members: [],
  }));
}

function stateAdd(state, p) {
  state.size += 1;
  state.muSum += p.effMu;
  state.sigSqSum += p.effSigSq;
  if (p.role !== null) state.roleCounts.set(p.role, (state.roleCounts.get(p.role) ?? 0) + 1);
  state.members.push(p);
}

function stateRemove(state, p) {
  state.size -= 1;
  state.muSum -= p.effMu;
  state.sigSqSum -= p.effSigSq;
  if (p.role !== null) {
    const next = (state.roleCounts.get(p.role) ?? 1) - 1;
    if (next <= 0) state.roleCounts.delete(p.role);
    else state.roleCounts.set(p.role, next);
  }
  const memberIndex = state.members.indexOf(p);
  if (memberIndex >= 0) state.members.splice(memberIndex, 1);
}

function laneCost(player, lane) {
  const first = player.preferences?.firstLane ?? null;
  const second = player.preferences?.secondLane ?? null;
  if (first === lane) return LANE_PREFERENCE_COST.first;
  if (second === lane) return LANE_PREFERENCE_COST.second;
  if (first === null && second === null) return LANE_PREFERENCE_COST.open;
  return LANE_PREFERENCE_COST.other;
}

function laneMatchKind(player, lane) {
  const first = player.preferences?.firstLane ?? null;
  const second = player.preferences?.secondLane ?? null;
  if (first === lane) return 'first';
  if (second === lane) return 'second';
  return first === null && second === null ? 'open' : 'other';
}

/**
 * Find the minimum-cost Top(2)/Central(1)/Bottom(2) assignment for one
 * 5-player team.  The player order and lane order are fixed so equal-cost
 * assignments are deterministic and independent of input array order.
 */
function assignTeamLanes(group) {
  if (!Array.isArray(group) || group.length !== DEFAULT_TEAM_SIZE) {
    return { enabled: false, cost: 0, assignments: new Map(), matched: 0, total: group?.length ?? 0, requested: 0, firstChoice: 0, secondChoice: 0 };
  }
  const ordered = [...group].sort((a, b) => a.key.localeCompare(b.key));
  const counts = { top: 0, central: 0, bottom: 0 };
  const assigned = new Map();
  let best = null;

  function signature() {
    return ordered.map((player) => assigned.get(player.key)).join(',');
  }

  function visit(index, cost) {
    if (index === ordered.length) {
      const candidate = { cost, signature: signature(), assignments: new Map(assigned) };
      if (!best || candidate.cost < best.cost || (candidate.cost === best.cost && candidate.signature < best.signature)) {
        best = candidate;
      }
      return;
    }
    const player = ordered[index];
    for (const lane of TEAM_LANES) {
      if (counts[lane] >= TEAM_LANE_CAPACITY[lane]) continue;
      counts[lane] += 1;
      assigned.set(player.key, lane);
      visit(index + 1, cost + laneCost(player, lane));
      assigned.delete(player.key);
      counts[lane] -= 1;
    }
  }

  visit(0, 0);
  const assignments = best?.assignments ?? new Map();
  let matched = 0;
  let requested = 0;
  let firstChoice = 0;
  let secondChoice = 0;
  for (const player of ordered) {
    const first = player.preferences?.firstLane ?? null;
    const second = player.preferences?.secondLane ?? null;
    if (first !== null || second !== null) requested += 1;
    const kind = laneMatchKind(player, assignments.get(player.key));
    if (kind === 'first') {
      matched += 1;
      firstChoice += 1;
    } else if (kind === 'second') {
      matched += 1;
      secondChoice += 1;
    }
  }
  return {
    enabled: true,
    cost: best?.cost ?? 0,
    assignments,
    matched,
    total: requested,
    requested,
    firstChoice,
    secondChoice,
  };
}

function cachedTeamLanes(group, cache) {
  if (!cache) return assignTeamLanes(group);
  const cacheKey = partitionSignature([group]);
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const assigned = assignTeamLanes(group);
  cache.set(cacheKey, assigned);
  return assigned;
}

/**
 * v2 search objective split into its lexicographic parts. fairness: TRUE
 * probability-space worstPairDeviation — max over team pairs of
 * |pairwisePredictWin(i, j) - 0.5| — evaluated inline from the incremental
 * team aggregates (same math as the reported diagnostics, so what the search
 * minimizes is exactly what gets reported). secondary: weighted sum of the
 * enabled balance terms; each balance* flag zeroes its own contribution and
 * fairness itself is never disabled. Normalization follows the module-header
 * notes.
 */
function scoreFromStates(states, ctx) {
  const K = states.length;

  let worstDeviation = 0;
  for (let i = 0; i < K; i += 1) {
    for (let j = i + 1; j < K; j += 1) {
      const si = states[i];
      const sj = states[j];
      // predict-win.js L113-124 with n = 2 teams (denominator n(n-1)/2 = 1)
      const p = phiMajorCDF(
        (si.muSum - sj.muSum) / Math.sqrt(ctx.twoBetaSq + si.sigSqSum + sj.sigSqSum)
      );
      const dev = p < 0.5 ? 0.5 - p : p - 0.5;
      if (dev > worstDeviation) worstDeviation = dev;
    }
  }
  const fairness = ctx.cfg.FAIRNESS_WEIGHT * worstDeviation;

  let secondary = 0;

  if (ctx.balanceRating && K > 1) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const s of states) {
      const avg = s.muSum / s.size;
      if (avg < min) min = avg;
      if (avg > max) max = avg;
      sum += avg;
    }
    const overall = sum / K;
    const norm = overall !== 0 ? (max - min) / Math.abs(overall) : max - min;
    secondary += ctx.cfg.MU_SPREAD_WEIGHT * norm;
  }

  if (ctx.balanceUncertainty && K > 1) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const s of states) {
      const agg = Math.sqrt(s.sigSqSum);
      if (agg < min) min = agg;
      if (agg > max) max = agg;
      sum += agg;
    }
    const mean = sum / K;
    if (mean > 0) secondary += ctx.cfg.UNCERTAINTY_WEIGHT * ((max - min) / mean);
  }

  if (ctx.balanceRoles) {
    // ctx.unionRoles is the set of declared roles across ALL players; it is
    // invariant under reassignment (a player carries its role into whatever
    // team it joins), so it is hoisted out of this hot loop (built once in
    // buildTeams) instead of being recomputed from states on every call.
    let raw = 0;
    for (const role of ctx.unionRoles) {
      let min = Infinity;
      let max = -Infinity;
      for (const s of states) {
        const c = s.roleCounts.get(role) ?? 0;
        if (c < min) min = c;
        if (c > max) max = c;
      }
      raw += max - min;
    }
    secondary += ctx.cfg.ROLE_WEIGHT * (raw / ctx.playersPerTeam);
  }

  if (ctx.lanePreferenceObjective) {
    let lanePenalty = 0;
    for (const state of states) lanePenalty += cachedTeamLanes(state.members, ctx.laneCache).cost;
    // Every 5-player team has exactly five assigned slots; dividing by the
    // maximum possible cost keeps this term in the same 0..1 neighborhood as
    // the other secondary terms.  It can only decide inside the fairness band.
    secondary += ctx.cfg.LANE_WEIGHT * (lanePenalty / (ctx.playerCount * 2));
  }

  return { fairness, secondary };
}

/**
 * STRICT move-acceptance comparator for the heuristic local search (swaps,
 * rotations). A candidate is accepted only when it beats the incumbent
 * outright:
 *   - fairness lower by more than FAIRNESS_TIE_EPS, or
 *   - fairness equal within FAIRNESS_TIE_EPS AND strictly smaller secondary.
 *
 * The historical version banded its tie window at TEAM_BUILDER_CONFIG.
 * FAIRNESS_EPS (1e-3), which is NOT transitive: with fairness values spaced
 * inside the band, A < B < C < A cycles exist, so "better" depended on scan
 * order and a descent could drift more than eps away from the global band
 * optimum. This strict relation removes the upward-drift component entirely;
 * what remains is a total-order-style descent whose only non-monotone residue
 * is sub-1e-12 fairness jitter on secondary-improving ties. Canonical FINAL
 * selection among genuinely tied solutions is handled separately by
 * selectWithinFairnessBand() below.
 */
function betterThan(a, b) {
  const delta = a.fairness - b.fairness;
  if (delta < -FAIRNESS_TIE_EPS) return true;
  if (Math.abs(delta) <= FAIRNESS_TIE_EPS) return a.secondary < b.secondary;
  return false;
}

/**
 * Canonical FINAL selection among solutions whose fairness is effectively
 * tied: returns the entry minimizing `secondary` among
 * `{e | e.fairness <= min(entries.fairness) + eps}`, tie-breaking by lower
 * fairness, then earliest index. Pure and deterministic: single forward pass,
 * no input mutation, and the winning entry object itself is returned so any
 * extra properties pass through untouched. Returns null for an empty list.
 *
 * Why this exists: the old FAIRNESS_EPS-banded acceptance comparator was
 * non-transitive, so which near-tied candidate "won" depended on enumeration
 * order and could sit more than eps above the true optimum of the band. This
 * helper defines the band against the GLOBAL minimum fairness instead, making
 * the winner independent of scan order.
 *
 * Streaming equivalence (exact path): partitions stream through a running-
 * band reduction with exactly these semantics — keep every candidate with
 * `fairness <= runningMin + eps`; when a strictly lower fairness arrives the
 * band resets and members pushed out of the NEW band are discarded.
 * Discarded candidates can never re-enter the band of the final minimum M:
 * at discard time their fairness exceeded runningMin + eps, runningMin only
 * decreases towards M, so their fairness exceeds M + eps forever. Running the
 * pairwise reduction over the surviving band therefore yields exactly the
 * batch result documented above (the global-minimum entry itself is never
 * prunable, so the survivors always contain the full final band).
 *
 * @param {Array<{fairness:number,secondary:number}>} entries candidate
 *        descriptors; extra properties allowed and preserved on the winner
 * @param {number} [eps=TEAM_BUILDER_CONFIG.FAIRNESS_EPS] band width
 * @returns {Object|null} winning entry (same reference) or null when empty
 */
export function selectWithinFairnessBand(entries, eps = TEAM_BUILDER_CONFIG.FAIRNESS_EPS) {
  if (!Array.isArray(entries)) throw new Error('entries は配列にしてください');
  // Pass 1 — running-band reduction: maintain the set of candidates inside
  // the band of the running minimum fairness. An entry failing its arrival
  // check (fairness > runningMin_then + eps) can never be in the final band
  // (runningMin only decreases towards M), and an entry pruned later by a
  // stricter band provably stays outside it too (see JSDoc).
  const band = [];
  let runningMin = Infinity;
  for (const entry of entries) {
    const fairness = entry.fairness;
    if (fairness < runningMin) runningMin = fairness; // strictly-lower => reset
    const limit = runningMin + eps;
    let write = 0;
    for (let i = 0; i < band.length; i += 1) {
      if (band[i].fairness <= limit) {
        band[write] = band[i];
        write += 1;
      }
    }
    band.length = write;
    if (fairness <= limit) band.push(entry);
  }
  if (band.length === 0) return null;
  // Pass 2 — canonical pick inside the (now exact) final band: minimum
  // secondary, then lower fairness; full ties keep the earlier entry, which
  // preserves the lowest-index tie-break because the pass runs in order.
  let winner = band[0];
  for (let i = 1; i < band.length; i += 1) {
    const entry = band[i];
    if (
      entry.secondary < winner.secondary ||
      (entry.secondary === winner.secondary && entry.fairness < winner.fairness)
    ) {
      winner = entry;
    }
  }
  return winner;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Per-attempt starting-point transform: rotate an already-ranked player list
 * by `pivot`. Callers apply it AFTER each initializer's internal deterministic
 * ranking (strength-desc snake / most-constrained-first greedy): that ranking
 * would otherwise nullify any pre-shuffle of its input whenever strengths are
 * distinct, collapsing every restart onto the identical partition and making
 * excludePartitions rerolls structurally impossible (no alternative start =>
 * no alternative local optimum => permanent rerollRejected).
 */
function rotateForAttempt(order, pivot) {
  if (!pivot) return order;
  const n = order.length;
  const p = pivot % n;
  return p === 0 ? order : [...order.slice(p), ...order.slice(0, p)];
}

function assignInitialSnake(players, sizes, attemptRotation = 0, reverseDirection = false) {
  const sorted = [...players].sort((a, b) => b.strength - a.strength);
  const order = rotateForAttempt(sorted, attemptRotation);
  const groups = sizes.map(() => []);
  let pos = 0;
  let dir = reverseDirection ? -1 : 1;
  while (pos < order.length) {
    const indices = [];
    for (let pass = 0; pass < sizes.length; pass += 1) {
      indices.push(dir === 1 ? pass : sizes.length - 1 - pass);
    }
    let placedAny = false;
    for (const idx of indices) {
      if (pos >= order.length) break;
      if (groups[idx].length < sizes[idx]) {
        groups[idx].push(order[pos]);
        pos += 1;
        placedAny = true;
      }
    }
    if (!placedAny) break;
    dir = -dir;
  }
  return groups;
}

/**
 * Constraint-aware initial assignment used when mustSeparate is active.
 * Greedy sequential fill that walks teams in size-descending order and skips
 * any team whose current members conflict with the player under canJoinTeam.
 * Player order is most-constrained-first (separation degree desc, then
 * strength desc): heavily separated players claim slots while capacity is
 * still available, avoiding false "infeasible" failures of plain
 * strength-order first-fit on feasible inputs (e.g., a clique arriving after
 * earlier teams already filled up). Throws only when no team can legally take
 * a player, mirroring the exact path's message style. Every subsequent search
 * move is also constraint-filtered, so legality is preserved end to end; the
 * snake draft alone cannot guarantee this because an illegal pair placed up
 * front can survive improving-only descent. `attemptRotation` rotates the
 * ranked order (see rotateForAttempt) so constrained rerolls also get
 * diversified starting points; every placement stays constraint-checked, so
 * legality is unaffected (a rotated order can only hit the over-constrained
 * throw earlier, which runHeuristic handles per attempt).
 */
function assignInitialConstraintAware(seedOrder, sizes, sepSet, attemptRotation = 0) {
  const groups = sizes.map(() => []);
  // Degree map keyed by the ENCODED key form: sepSet entries are stored
  // encoded (see edgeKey/encodeKey) and parsed back with split('|').
  const degree = new Map();
  for (const p of seedOrder) degree.set(encodeKey(p.key), 0);
  for (const edge of sepSet) {
    const [a, b] = edge.split('|');
    if (degree.has(a)) degree.set(a, degree.get(a) + 1);
    if (degree.has(b)) degree.set(b, degree.get(b) + 1);
  }
  const ranked = [...seedOrder].sort(
    (a, b) =>
      degree.get(encodeKey(b.key)) - degree.get(encodeKey(a.key)) || b.strength - a.strength
  );
  const order = rotateForAttempt(ranked, attemptRotation);
  const teamOrder = sizes.map((_, index) => index).sort((a, b) => sizes[b] - sizes[a]);
  for (const player of order) {
    let placed = false;
    for (const t of teamOrder) {
      if (groups[t].length >= sizes[t]) continue;
      if (!canJoinTeam(groups[t], player, sepSet)) continue;
      groups[t].push(player);
      placed = true;
      break;
    }
    if (!placed) {
      throw new Error('制約を満たすチーム編成が存在しません(mustSeparateが過剰です)');
    }
  }
  return groups;
}

function shuffledByRng(players, rng) {
  const copy = [...players];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function applySwapStates(states, left, right, x, y) {
  stateRemove(states[left], x);
  stateAdd(states[right], x);
  stateRemove(states[right], y);
  stateAdd(states[left], y);
}

/** Steepest-descent sweep over all cross-team pair swaps (sizes preserved). */
function findBestSwap(groups, states, ctx, currentParts) {
  let bestParts = currentParts;
  let bestMove = null;
  const K = groups.length;
  for (let left = 0; left < K; left += 1) {
    for (let right = left + 1; right < K; right += 1) {
      const gl = groups[left];
      const gr = groups[right];
      for (let li = 0; li < gl.length; li += 1) {
        for (let ri = 0; ri < gr.length; ri += 1) {
          if (performance.now() > ctx.deadline) return bestMove;
          const x = gl[li];
          const y = gr[ri];
          if (ctx.mustSeparate) {
            if (!canJoinTeamExcept(gl, x, y, ctx.mustSeparate)) continue;
            if (!canJoinTeamExcept(gr, y, x, ctx.mustSeparate)) continue;
          }
          applySwapStates(states, left, right, x, y);
          const candidate = scoreFromStates(states, ctx);
          applySwapStates(states, left, right, y, x); // exact revert
          // Strict acceptance only (see betterThan): a move must beat the
          // CURRENT state outright — fairness down beyond FAIRNESS_TIE_EPS or
          // tied within it with strictly lower secondary — so no chain of
          // accepted moves can drift fairness upward; then keep the
          // comparator-best of those.
          if (betterThan(candidate, currentParts) && betterThan(candidate, bestParts)) {
            bestParts = candidate;
            bestMove = { left, li, right, ri };
          }
        }
      }
    }
  }
  return bestMove;
}

function applyRotationStates(states, a, b, c, pa, pb, pc) {
  // pa: a->b, pb: b->c, pc: c->a
  stateRemove(states[a], pa);
  stateAdd(states[b], pa);
  stateRemove(states[b], pb);
  stateAdd(states[c], pb);
  stateRemove(states[c], pc);
  stateAdd(states[a], pc);
}

function undoRotationStates(states, a, b, c, pa, pb, pc) {
  stateRemove(states[b], pa);
  stateAdd(states[a], pa);
  stateRemove(states[c], pb);
  stateAdd(states[b], pb);
  stateRemove(states[a], pc);
  stateAdd(states[c], pc);
}

/**
 * Greedy sweep over 3-way rotations (one player moves from each of three
 * teams to the next; sizes preserved everywhere).
 */
function findBestRotation(groups, states, ctx, currentParts) {
  let bestParts = currentParts;
  let bestMove = null;
  const K = groups.length;
  for (let a = 0; a < K; a += 1) {
    for (let b = a + 1; b < K; b += 1) {
      for (let c = b + 1; c < K; c += 1) {
        const ga = groups[a];
        const gb = groups[b];
        const gc = groups[c];
        for (let ai = 0; ai < ga.length; ai += 1) {
          for (let bi = 0; bi < gb.length; bi += 1) {
            for (let ci = 0; ci < gc.length; ci += 1) {
              if (performance.now() > ctx.deadline) return bestMove;
              const pa = ga[ai];
              const pb = gb[bi];
              const pc = gc[ci];
              if (ctx.mustSeparate) {
                if (!canJoinTeamExcept(gb, pb, pa, ctx.mustSeparate)) continue;
                if (!canJoinTeamExcept(gc, pc, pb, ctx.mustSeparate)) continue;
                if (!canJoinTeamExcept(ga, pa, pc, ctx.mustSeparate)) continue;
              }
              applyRotationStates(states, a, b, c, pa, pb, pc);
              const candidate = scoreFromStates(states, ctx);
              undoRotationStates(states, a, b, c, pa, pb, pc);
              if (betterThan(candidate, currentParts) && betterThan(candidate, bestParts)) {
                bestParts = candidate;
                bestMove = { a, b, c, ai, bi, ci };
              }
            }
          }
        }
      }
    }
  }
  return bestMove;
}

/**
 * Variable-neighborhood descent: repeat pair swaps to a local optimum, then
 * try 3-way rotations; if a rotation improves, go back to swaps.
 * Returns the final parts; mutates groups/states in place. Counts every
 * APPLIED improving move in counters.iterations. The visited-signature set is
 * retained as cheap termination insurance on purpose: betterThan is now a
 * STRICT comparator (no FAIRNESS_EPS-wide band), but it is still not a proven
 * strict total order across the FAIRNESS_TIE_EPS tie window — secondary can
 * trade against sub-nano fairness deltas, so a cycling descent cannot be
 * ruled out analytically. The signature guard makes termination unconditional
 * at negligible cost (strictly-improving moves rarely revisit anything).
 */
function localImprove(groups, states, ctx, counters) {
  let current = scoreFromStates(states, ctx);
  const visited = new Set([partitionSignature(groups)]);
  for (;;) {
    if (performance.now() > ctx.deadline) return current;
    let applied = false;
    const swap = findBestSwap(groups, states, ctx, current);
    if (swap) {
      const { left, li, right, ri } = swap;
      const x = groups[left][li];
      const y = groups[right][ri];
      [groups[left][li], groups[right][ri]] = [groups[right][ri], groups[left][li]];
      const sig = partitionSignature(groups);
      if (!visited.has(sig)) {
        visited.add(sig);
        applySwapStates(states, left, right, x, y);
        current = scoreFromStates(states, ctx);
        counters.iterations += 1;
        applied = true;
      } else {
        // revisit under the not-provably-terminating comparator: undo and stay put
        [groups[left][li], groups[right][ri]] = [groups[right][ri], groups[left][li]];
      }
    }
    if (!applied) {
      const rot = findBestRotation(groups, states, ctx, current);
      if (rot) {
        const { a, b, c, ai, bi, ci } = rot;
        const pa = groups[a][ai];
        const pb = groups[b][bi];
        const pc = groups[c][ci];
        groups[a][ai] = pc;
        groups[b][bi] = pa;
        groups[c][ci] = pb;
        const sig = partitionSignature(groups);
        if (!visited.has(sig)) {
          visited.add(sig);
          applyRotationStates(states, a, b, c, pa, pb, pc);
          current = scoreFromStates(states, ctx);
          counters.iterations += 1;
          applied = true;
        } else {
          groups[a][ai] = pa;
          groups[b][bi] = pb;
          groups[c][ci] = pc; // revisit: undo and stay put
        }
      }
    }
    if (!applied) return current;
    if (performance.now() > ctx.deadline) return current;
  }
}

function exactSearchCacheKey(players, sizes, ctx) {
  return JSON.stringify([
    sizes,
    ctx.balanceRating,
    ctx.balanceUncertainty,
    ctx.balanceRoles,
    ctx.lanePreferenceObjective,
    [...(ctx.mustSeparate ?? [])].sort(),
    players.map((player) => [
      player.key,
      player.effMu,
      player.effSigSq,
      player.role,
      player.preferences.firstLane,
      player.preferences.secondLane,
    ]),
  ]);
}

function exactOutcomeFromCache(cache, players, sizes, ctx) {
  const materialize = (entryIndex) => {
    let offset = entryIndex * players.length;
    return sizes.map((size) => {
      const group = Array.from(
        cache.groups.slice(offset, offset + size),
        (index) => players[index]
      );
      offset += size;
      return group;
    });
  };
  const excluded = (index) =>
    ctx.excludePartitions !== null && ctx.excludePartitions.has(cache.signatures[index]);
  const winnerIndex = (isFeasible) => {
    let minFairness = Infinity;
    for (let index = 0; index < cache.count; index += 1) {
      if (isFeasible && excluded(index)) continue;
      if (cache.fairness[index] < minFairness) minFairness = cache.fairness[index];
    }
    if (minFairness === Infinity) return null;
    const limit = minFairness + TEAM_BUILDER_CONFIG.FAIRNESS_EPS;
    let winner = null;
    for (let index = 0; index < cache.count; index += 1) {
      if (isFeasible && excluded(index)) continue;
      if (cache.fairness[index] > limit) continue;
      if (
        winner === null ||
        cache.secondary[index] < cache.secondary[winner] ||
        (cache.secondary[index] === cache.secondary[winner] &&
          cache.fairness[index] < cache.fairness[winner])
      ) {
        winner = index;
      }
    }
    return winner;
  };
  const winnerAnyIndex = winnerIndex(false);
  const winnerFeasibleIndex = winnerIndex(true);
  const chosenIndex = winnerFeasibleIndex ?? winnerAnyIndex;
  const chosenGroups = materialize(chosenIndex);
  let evaluated = cache.count;
  if (ctx.excludePartitions !== null) {
    evaluated = 0;
    for (let index = 0; index < cache.count; index += 1) {
      if (!excluded(index)) evaluated += 1;
    }
  }
  return {
    groups: chosenGroups,
    parts: { fairness: cache.fairness[chosenIndex], secondary: cache.secondary[chosenIndex] },
    evaluated,
    bestAny: {
      parts: { fairness: cache.fairness[winnerAnyIndex], secondary: cache.secondary[winnerAnyIndex] },
      groups: materialize(winnerAnyIndex),
    },
    bestFeasible: winnerFeasibleIndex !== null
      ? {
          parts: {
            fairness: cache.fairness[winnerFeasibleIndex],
            secondary: cache.secondary[winnerFeasibleIndex],
          },
          groups: materialize(winnerFeasibleIndex),
        }
      : null,
  };
}

/**
 * Exact search cache used by the web candidate endpoint.  One enumeration
 * retains the scored partition descriptors, allowing successive exclusions
 * to select the next exact candidate without enumerating the same roster ten
 * times.  The cache is caller-owned and keyed by the complete search input;
 * ordinary buildTeams calls remain unchanged when it is omitted.
 */
function enumerateExact(players, sizes, ctx, cache = null) {
  const cacheKey = cache ? exactSearchCacheKey(players, sizes, ctx) : null;
  if (cache?.key === cacheKey && cache.count > 0) {
    return exactOutcomeFromCache(cache, players, sizes, ctx);
  }
  if (cache) cache.enumerations = (cache.enumerations ?? 0) + 1;
  const groupCount = sizes.length;
  const groups = Array.from({ length: groupCount }, () => []);
  const states = createTeamStates(groupCount);
  const sepSet = ctx.mustSeparate;
  const excludeSet = ctx.excludePartitions;
  const eps = TEAM_BUILDER_CONFIG.FAIRNESS_EPS;
  const bandAny = [];
  const bandFeasible = [];
  let runningMinAny = Infinity;
  let runningMinFeasible = Infinity;
  let evaluated = 0;
  const cacheCapacity = cache ? Math.max(1, estimatePartitionCount(sizes)) : 0;
  const cacheFairness = cache ? new Float64Array(cacheCapacity) : null;
  const cacheSecondary = cache ? new Float64Array(cacheCapacity) : null;
  const cacheGroups = cache ? new Uint16Array(cacheCapacity * players.length) : null;
  const cacheSignatures = cache ? [] : null;
  let cacheCount = 0;
  const playerIndexByKey = cache ? new Map() : null;
  if (playerIndexByKey) {
    for (let i = 0; i < players.length; i += 1) playerIndexByKey.set(players[i].key, i);
  }

  // Running-band insertion for ONE newcomer whose running minimum is
  // `runningMin`: prune retained members outside min(runningMin,
  // newcomer)+eps (a strict new minimum tightens the band), then snapshot the
  // newcomer only when it itself sits inside that limit.
  function enterRunningBand(band, runningMin, parts) {
    const limit = Math.min(runningMin, parts.fairness) + eps;
    let write = 0;
    for (let i = 0; i < band.length; i += 1) {
      if (band[i].fairness <= limit) {
        band[write] = band[i];
        write += 1;
      }
    }
    band.length = write;
    if (parts.fairness <= limit) {
      band.push({
        fairness: parts.fairness,
        secondary: parts.secondary,
        groups: groups.map((group) => [...group]),
      });
    }
  }

  function recurse(index) {
    if (index === players.length) {
      const parts = scoreFromStates(states, ctx);
      if (cache) {
        if (cacheCount >= cacheCapacity) {
          throw new Error('内部エラー: exact候補キャッシュ容量を超えました');
        }
        const signature = partitionSignature(groups);
        cacheFairness[cacheCount] = parts.fairness;
        cacheSecondary[cacheCount] = parts.secondary;
        let offset = cacheCount * players.length;
        for (const group of groups) {
          for (const player of group) {
            cacheGroups[offset] = playerIndexByKey.get(player.key);
            offset += 1;
          }
        }
        cacheSignatures.push(signature);
        cacheCount += 1;
        if (ctx.excludePartitions === null || !ctx.excludePartitions.has(signature)) {
          evaluated += 1;
        }
        return;
      }
      const excluded = excludeSet !== null && excludeSet.has(partitionSignature(groups));
      enterRunningBand(bandAny, runningMinAny, parts);
      if (parts.fairness < runningMinAny) runningMinAny = parts.fairness;
      if (!excluded) {
        // excluded leaves keep the pre-change semantics of `evaluated`;
        // band-discarded leaves are counted here all the same.
        evaluated += 1;
        enterRunningBand(bandFeasible, runningMinFeasible, parts);
        if (parts.fairness < runningMinFeasible) runningMinFeasible = parts.fairness;
      }
      return;
    }
    // symmetry breaking: among empty teams, only the first team of EACH DISTINCT
    // size may receive this player (empty teams with equal capacity are interchangeable).
    // Valid because the objective and all constraints are invariant under
    // permutation of same-size teams (partitionSignature is canonical over
    // team permutations, so exclusions are permutation-invariant as well).
    const firstOpenBySize = new Map();
    for (let t = 0; t < groupCount; t += 1) {
      if (states[t].size === 0 && !firstOpenBySize.has(sizes[t])) {
        firstOpenBySize.set(sizes[t], t);
      }
    }
    const player = players[index];
    for (let team = 0; team < groupCount; team += 1) {
      if (states[team].size >= sizes[team]) continue;
      if (states[team].size === 0 && firstOpenBySize.get(sizes[team]) !== team) continue;
      if (sepSet && !canJoinTeam(groups[team], player, sepSet)) continue; // prune subtree
      stateAdd(states[team], player);
      groups[team].push(player);
      recurse(index + 1);
      groups[team].pop();
      stateRemove(states[team], player);
    }
  }

  recurse(0);
  if (cache) {
    if (cacheCount === 0) {
      throw new Error('制約を満たすチーム編成が存在しません(mustSeparateが過剰です)');
    }
    cache.key = cacheKey;
    cache.count = cacheCount;
    cache.fairness = cacheFairness.subarray(0, cacheCount);
    cache.secondary = cacheSecondary.subarray(0, cacheCount);
    cache.groups = cacheGroups.subarray(0, cacheCount * players.length);
    cache.signatures = cacheSignatures;
    return exactOutcomeFromCache(cache, players, sizes, ctx);
  }
  const winnerAny = selectWithinFairnessBand(bandAny, eps);
  if (!winnerAny) {
    throw new Error('制約を満たすチーム編成が存在しません(mustSeparateが過剰です)');
  }
  const winnerFeasible = selectWithinFairnessBand(bandFeasible, eps);
  const chosen = winnerFeasible ?? winnerAny;
  return {
    groups: chosen.groups,
    parts: { fairness: chosen.fairness, secondary: chosen.secondary },
    evaluated,
    bestAny: {
      parts: { fairness: winnerAny.fairness, secondary: winnerAny.secondary },
      groups: winnerAny.groups,
    },
    bestFeasible: winnerFeasible
      ? {
          parts: { fairness: winnerFeasible.fairness, secondary: winnerFeasible.secondary },
          groups: winnerFeasible.groups,
        }
      : null,
  };
}

/**
 * Multi-start heuristic search. Honors ctx.excludePartitions: an excluded
 * partition is never eligible as the feasible best; the best partition found
 * ignoring exclusions (bestAny) is tracked alongside so buildTeams can
 * enforce the reroll-tolerance gate — the feasible best is accepted only
 * when its probability-space worstPairDeviation is within
 * options.rerollTolerance of the reference, otherwise the caller receives a
 * structured meta.rerollRejected result instead of a silently degraded match.
 *
 * Cross-restart selection no longer uses the (historically non-transitive)
 * banded comparator: every attempt's final local optimum is collected and the
 * winner is chosen once, canonically, by selectWithinFairnessBand over the
 * per-attempt results — minimum secondary inside one FAIRNESS_EPS band around
 * the global attempt-minimum fairness, tie-break lower fairness then earliest
 * attempt. The result therefore cannot depend on restart finishing order.
 */
function runHeuristic(players, sizes, ctx, resolvedOptions) {
  const attempts = resolvedOptions.heuristicAttempts;
  const attemptResults = []; // {fairness, secondary, groups, excluded}
  const counters = { iterations: 0 };
  let multiStarts = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0 && performance.now() > ctx.deadline) break;
    const rng = mulberry32(resolvedOptions.seed + attempt * 2654435761);
    const seedOrder = attempt === 0 ? [...players] : shuffledByRng(players, rng);
    // Multi-start diversity: attempt 0 stays the plain strength-desc snake
    // (determinism pin); later attempts rotate the initializer's ranked order
    // by an rng-drawn pivot and alternate the snake direction. The rotation is
    // applied inside the initializers AFTER their internal ranking, because
    // that ranking alone re-converged every restart to one identical
    // partition, leaving excludePartitions rerolls with no alternative start.
    const attemptRotation = attempt === 0 ? 0 : Math.floor(rng() * players.length);
    const reverseDirection = attempt % 2 === 1;
    let groups;
    try {
      groups = ctx.mustSeparate
        ? assignInitialConstraintAware(seedOrder, sizes, ctx.mustSeparate, attemptRotation)
        : assignInitialSnake(seedOrder, sizes, attemptRotation, reverseDirection);
    } catch (error) {
      // A greedy initializer can hit a dead end even when another rotation
      // has a legal assignment.  Keep trying every restart; only the
      // no-success check below reports infeasibility after all attempts.
      continue;
    }
    const states = createTeamStates(sizes.length);
    for (let t = 0; t < sizes.length; t += 1) {
      for (const p of groups[t]) stateAdd(states[t], p);
    }
    localImprove(groups, states, ctx, counters);
    const parts = scoreFromStates(states, ctx);
    multiStarts += 1;
    const excluded =
      ctx.excludePartitions !== null && ctx.excludePartitions.has(partitionSignature(groups));
    attemptResults.push({
      fairness: parts.fairness,
      secondary: parts.secondary,
      groups: groups.map((g) => [...g]),
      excluded,
    });
    if (performance.now() > ctx.deadline) break;
  }
  if (attemptResults.length === 0) {
    throw new Error('制約を満たすチーム編成が見つかりませんでした');
  }
  const eps = TEAM_BUILDER_CONFIG.FAIRNESS_EPS;
  const winnerAny = selectWithinFairnessBand(attemptResults, eps);
  const winnerFeasible = selectWithinFairnessBand(
    attemptResults.filter((result) => !result.excluded),
    eps
  );
  const chosen = winnerFeasible ?? winnerAny;
  return {
    groups: chosen.groups,
    parts: { fairness: chosen.fairness, secondary: chosen.secondary },
    iterations: counters.iterations,
    multiStarts,
    bestAny: {
      parts: { fairness: winnerAny.fairness, secondary: winnerAny.secondary },
      groups: winnerAny.groups,
    },
    bestFeasible: winnerFeasible
      ? {
          parts: { fairness: winnerFeasible.fairness, secondary: winnerFeasible.secondary },
          groups: winnerFeasible.groups,
        }
      : null,
  };
}

/**
 * Probability-space diagnostics for ONE candidate partition: full
 * pairwisePredictWin matrix plus worstPairDeviation = max|P - 0.5|. Labels
 * follow the success-path convention (teams sorted by average strength desc,
 * named Team A/B/...) so a rejection payload renders like a real result.
 * Called only at gate time / rejection-payload assembly — never inside the
 * search loops, which already optimize this exact quantity via
 * scoreFromStates.
 */
function overallDiagnosticsFor(groups) {
  const enriched = groups.map((group) => {
    let strSum = 0;
    for (const p of group) strSum += p.strength;
    return { group, avg: strSum / group.length };
  });
  enriched.sort((a, b) => b.avg - a.avg);
  const teamLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const names = enriched.map((_, i) => `Team ${teamLetters[i % teamLetters.length]}`);
  const ratingsByTeam = enriched.map(({ group }) =>
    group.map((p) => ({ mu: p.effMu, sigma: p.effSigma }))
  );
  const pairwise = [];
  let worstPairDeviation = 0;
  for (let i = 0; i < ratingsByTeam.length; i += 1) {
    for (let j = i + 1; j < ratingsByTeam.length; j += 1) {
      const pA = pairwisePredictWin(ratingsByTeam[i], ratingsByTeam[j]);
      pairwise.push({ a: names[i], b: names[j], pA });
      const dev = Math.abs(pA - 0.5);
      if (dev > worstPairDeviation) worstPairDeviation = dev;
    }
  }
  return { pairwise, worstPairDeviation };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Build balanced teams.
 *
 * @param {Array<{name?:string,id?:string|number,rating?:number,mu?:number,sigma?:number,role?:string}>} playersInput
 * @param {Object} [options]
 * @param {number} [options.teamCount]
 * @param {number} [options.teamSize]
 * @param {'tournament'} [options.mode] preset: teamSize=5 (explicit teamSize
 *        must also be 5), timeLimitMs default 8000, role balancing on.
 *        Explicit teamCount is allowed only when it resolves to full 5-player teams.
 * @param {{mustSeparate?:Array<[string,string]>,lockedPlayers?:Array,captains?:Array}} [options.constraints]
 *        mustSeparate: hard constraint; each entry accepts a player id
 *        (exact match) or — for id-less players only — their name
 *        (case-insensitive).
 *        lockedPlayers/captains: accepted + shape-validated only (reserved
 *        extension point, reported via meta.extensionHooks).
 * @param {string[]} [options.excludePartitions] canonical signatures produced
 *        by partitionSignature(groups); those partitions are forbidden on
 *        both paths. With exclusions active the reroll-tolerance gate applies
 *        in PROBABILITY space: the best non-excluded solution is accepted only
 *        when its worstPairDeviation is within options.rerollTolerance of the
 *        unrestricted best's (meta.rerollAccepted=true); otherwise the result
 *        is teams:[] with meta.rerollRejected=true, meta.rerollReason=
 *        'no-alternative-within-tolerance', diagnostics meta.bestFairnessAny /
 *        meta.bestFairnessNonExcluded (probability-space worstPairDeviation of
 *        the respective candidates) and overall/meta.fairness populated from
 *        the best-found partition — no exception.
 * @param {number} [options.rerollTolerance] max probability-space fairness
 *        (worstPairDeviation) regression vs the applied gate reference
 *        allowed for a rerolled solution; default
 *        TEAM_BUILDER_CONFIG.REROLL_TOLERANCE. Echoed in meta.rerollTolerance.
 * @param {number|null} [options.rerollBaselineWPD=null] external probability-
 *        space floor (worstPairDeviation) for the reroll gate — e.g. the
 *        ORIGINAL partition's deviation captured before a chain of exclusions
 *        accumulated. The applied reference becomes
 *        Math.min(rerollBaselineWPD ?? Infinity, this run's bestAnyWPD), so a
 *        degraded reroll run can never loosen the bar below what the original
 *        partition already achieved; it can only tighten it. The applied value
 *        is echoed as meta.rerollReferenceWPD. null/omitted keeps the previous
 *        behavior (reference = this run's bestAnyWPD).
 * @param {{rating?:number,uncertainty?:number,roles?:number}} [options.weights]
 *        deprecated: echoed into meta.weights for compatibility, NOT used in
 *        scoring (weights live in TEAM_BUILDER_CONFIG).
 * @param {boolean} [options.balanceRating=true] zero-out the mu-spread term
 * @param {boolean} [options.balanceUncertainty=true] zero-out the sigma term
 * @param {boolean} [options.balanceRoles=true] zero-out the role term
 * @param {number} [options.heuristicAttempts=24]
 * @param {number} [options.timeLimitMs=4000] (8000 in tournament mode)
 *        heuristic path only; the exact path ignores it (runtime is bounded
 *        by EXACT_PARTITION_LIMIT instead)
 * @param {number} [options.seed=0]
 * @param {Object} [options.exactCandidateCache] internal caller-owned cache
 *        for successive exact candidate exclusions
 * @param {boolean} [options.computeQuality=false] compute openskill match quality
 *        from true mu/sigma when provided (falls back to strength / SIGMA0)
 * @returns {{ teams: Object[], overall: Object, quality: number|null, balanceDifferencePercent: number, meta: Object }}
 */
export function buildTeams(playersInput, options = {}) {
  if (options.mode !== undefined && options.mode !== 'tournament') {
    throw new Error("mode は 'tournament' のみ対応しています");
  }
  const tournament = options.mode === 'tournament';
  if (tournament && options.teamSize !== undefined && options.teamSize !== DEFAULT_TEAM_SIZE) {
    throw new Error('大会モードではteamSize=5のみ指定できます');
  }
  const players = normalizePlayers(playersInput);

  const presetTeamSize =
    tournament && options.teamCount === undefined && options.teamSize === undefined
      ? DEFAULT_TEAM_SIZE
      : undefined;
  const sizes = resolveTeamSizes(players.length, {
    ...options,
    teamSize: options.teamSize ?? presetTeamSize,
  });

  // TOURNAMENT INVARIANT: organizers expect FULL teams of one single size.
  // In tournament mode EVERY resolved size must equal the effective base size
  // (teamSize is always 5 in tournament mode); any non-base chunk — a remainder tail
  // from teamSize splitting or an uneven split arriving via explicit
  // teamCount — rejects the build outright. The generic mode keeps arbitrary
  // remainder chunks ([5,5,5,4,3]-style) deliberately untouched.
  if (tournament) {
    const baseSize = DEFAULT_TEAM_SIZE;
    if (sizes.some((size) => size !== baseSize)) {
      throw new Error(`大会モードではチームサイズ${baseSize}のみ編成できます`);
    }
  }

  // ---- option validation (minimal) ----------------------------------------
  // Identity resolution for constraints: a provided player id matches exactly
  // (trimmed string compare); names resolve case-insensitively but ONLY for
  // id-less players — an id-carrying participant is addressed by its id. A
  // token matching both an id and an id-less name deterministically resolves
  // to the id.
  const identityById = new Map();
  const identityByName = new Map();
  for (const p of players) {
    if (p.id !== null) identityById.set(p.id, p.key);
    else identityByName.set(p.name.toLowerCase(), p.key);
  }
  const resolveIdentityKey = (value) => {
    const token = String(value ?? '').trim();
    if (!token) return null;
    return identityById.get(token) ?? identityByName.get(token.toLowerCase()) ?? null;
  };

  let constraints = options.constraints ?? undefined;
  if (constraints !== undefined && (constraints === null || typeof constraints !== 'object' || Array.isArray(constraints))) {
    throw new Error('constraints はオブジェクトにしてください');
  }
  const mustSeparatePairs = [];
  if (constraints?.mustSeparate !== undefined && constraints?.mustSeparate !== null) {
    if (!Array.isArray(constraints.mustSeparate)) {
      throw new Error('constraints.mustSeparate は [keyA,keyB] 配列の配列にしてください');
    }
    constraints.mustSeparate.forEach((pair, idx) => {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new Error(`constraints.mustSeparate[${idx}] は [keyA,keyB] の形式にしてください`);
      }
      const keys = pair.map(resolveIdentityKey);
      for (let k = 0; k < keys.length; k += 1) {
        if (!keys[k]) {
          throw new Error(`constraints.mustSeparate[${idx}] のプレイヤーが存在しません: ${pair[k]}`);
        }
      }
      if (keys[0] === keys[1]) {
        throw new Error(`constraints.mustSeparate[${idx}] は異なるプレイヤーを指定してください`);
      }
      mustSeparatePairs.push(keys);
    });
  }
  for (const hook of ['lockedPlayers', 'captains']) {
    const value = constraints?.[hook];
    if (value !== undefined && value !== null && !Array.isArray(value)) {
      throw new Error(`constraints.${hook} は配列にしてください`);
    }
  }
  const mustSeparateSet = mustSeparatePairs.length
    ? new Set(mustSeparatePairs.map(([a, b]) => edgeKey(a, b)))
    : null;

  let excludeList = [];
  if (options.excludePartitions !== undefined && options.excludePartitions !== null) {
    if (
      !Array.isArray(options.excludePartitions) ||
      options.excludePartitions.some((s) => typeof s !== 'string')
    ) {
      throw new Error('excludePartitions は署名文字列の配列にしてください');
    }
    excludeList = options.excludePartitions;
  }
  const excludePartitionSet = excludeList.length ? new Set(excludeList) : null;

  const rerollTolerance = options.rerollTolerance ?? TEAM_BUILDER_CONFIG.REROLL_TOLERANCE;
  if (typeof rerollTolerance !== 'number' || !Number.isFinite(rerollTolerance) || rerollTolerance < 0) {
    throw new Error('rerollTolerance は0以上の数値にしてください');
  }

  let rerollBaselineWPD = options.rerollBaselineWPD ?? null;
  if (
    rerollBaselineWPD !== null &&
    (typeof rerollBaselineWPD !== 'number' ||
      !Number.isFinite(rerollBaselineWPD) ||
      rerollBaselineWPD < 0)
  ) {
    throw new Error('rerollBaselineWPD は0以上の数値またはnullにしてください');
  }

  const resolvedOptions = {
    // deprecated echo only (kept for meta.weights consumers)
    weights: { ...DEFAULT_WEIGHTS, ...(options.weights ?? {}) },
    balanceRating: options.balanceRating ?? true,
    balanceUncertainty: options.balanceUncertainty ?? true,
    balanceRoles: options.balanceRoles ?? true,
    // single source of truth for the default (runHeuristic no longer
    // re-defaults); non-positive/non-integer input falls back to 24
    heuristicAttempts:
      Number.isInteger(options.heuristicAttempts) && options.heuristicAttempts >= 1
        ? options.heuristicAttempts
        : 24,
    timeLimitMs: options.timeLimitMs ?? (tournament ? 8000 : 4000),
    seed: options.seed ?? 0,
    mustSeparateSet,
    excludePartitionSet,
    // validated above; consumed by the reroll-tolerance gate below
    rerollTolerance,
    // external gate floor (null = deb49be behavior: reference is this run's
    // own bestAnyWPD); consumed by the reroll-tolerance gate below
    rerollBaselineWPD,
  };

  const startedAt = performance.now();
  const sortedPlayers = [...players].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  );

  // Declared-role union across all players; invariant under team assignment,
  // so scoreFromStates reads it from ctx instead of rebuilding per call.
  const unionRoles = new Set();
  for (const p of players) {
    if (p.role !== null) unionRoles.add(p.role);
  }
  const laneOptimization = sizes.every((size) => size === DEFAULT_TEAM_SIZE);
  const lanePreferenceObjective = laneOptimization && players.some(
    (p) => p.preferences.firstLane !== null || p.preferences.secondLane !== null
  );

  const ctx = {
    cfg: TEAM_BUILDER_CONFIG,
    // predict-win.js: n * BETASQ with n = 2 teams
    twoBetaSq: 2 * RATING_CONFIG.BETA ** 2,
    balanceRating: resolvedOptions.balanceRating,
    balanceUncertainty: resolvedOptions.balanceUncertainty,
    balanceRoles: resolvedOptions.balanceRoles,
    laneOptimization,
    lanePreferenceObjective,
    laneCache: new Map(),
    playerCount: players.length,
    unionRoles,
    mustSeparate: mustSeparateSet,
    excludePartitions: excludePartitionSet,
    playersPerTeam: players.length / sizes.length,
    deadline: Infinity, // set by the search runner
  };

  const partitionEstimate = estimatePartitionCount(sizes);
  let outcome;
  let method;
  if (partitionEstimate <= EXACT_PARTITION_LIMIT) {
    method = 'exact';
    outcome = enumerateExact(sortedPlayers, sizes, ctx, options.exactCandidateCache ?? null);
  } else {
    method = 'heuristic';
    ctx.deadline = startedAt + resolvedOptions.timeLimitMs;
    outcome = runHeuristic(sortedPlayers, sizes, ctx, resolvedOptions);
  }
  const elapsedMs = performance.now() - startedAt;

  // ---- reroll tolerance gate (only meaningful when exclusions exist) ------
  // A rerolled solution must not be dramatically worse than the unrestricted
  // best: accept the feasible best only when it stays within tolerance of the
  // applied reference. Both sides are measured in PROBABILITY space
  // (worstPairDeviation via predictWin) because REROLL_TOLERANCE is calibrated
  // in probability units — the same space the search comparator optimizes in,
  // so gate values and search values are directly comparable.
  // The reference is min(options.rerollBaselineWPD ?? Infinity,
  // this run's bestAnyWPD): an external baseline can only TIGHTEN the gate, so
  // a chain of degraded rerolls cannot ratchet the bar downward run over run.
  // With no baseline (null) this is exactly the historical deb49be behavior.
  // Each candidate is evaluated exactly ONCE here, outside the hot loop.
  let rerollRejection = null;
  let rerollReferenceWPD = null;
  if (excludePartitionSet !== null) {
    const bestAnyOverall = overallDiagnosticsFor(outcome.bestAny.groups);
    const feasibleOverall = outcome.bestFeasible
      ? overallDiagnosticsFor(outcome.bestFeasible.groups)
      : null;
    const reference = Math.min(
      resolvedOptions.rerollBaselineWPD ?? Infinity,
      bestAnyOverall.worstPairDeviation
    );
    rerollReferenceWPD = reference;
    const withinTolerance =
      feasibleOverall !== null &&
      feasibleOverall.worstPairDeviation <= reference + resolvedOptions.rerollTolerance;
    if (!withinTolerance) {
      rerollRejection = {
        bestFairnessAny: bestAnyOverall.worstPairDeviation,
        bestFairnessNonExcluded: feasibleOverall ? feasibleOverall.worstPairDeviation : null,
        bestAnyOverall,
      };
    }
  }
  if (rerollRejection !== null) {
    const rejectionElapsedMs = Number(elapsedMs.toFixed(1));
    // Structured rejection: teams stay empty (no code path may combine a
    // teams.length>=2 payload with rerollRejected=true), but overall and
    // meta.fairness carry the BEST FOUND (any) partition's values so
    // consumers can render WHY the reroll was rejected.
    return {
      teams: [],
      overall: rerollRejection.bestAnyOverall,
      quality: null,
      balanceDifferencePercent: 0,
      meta: {
        method,
        evaluated: method === 'exact' ? outcome.evaluated : outcome.multiStarts,
        elapsedMs: rejectionElapsedMs,
        sizes,
        weights: resolvedOptions.weights,
        seed: resolvedOptions.seed,
        partitionEstimate,
        optimizer: {
          type: method,
          iterations: method === 'exact' ? outcome.evaluated : outcome.iterations,
          elapsedMs: rejectionElapsedMs,
          multiStarts: method === 'exact' ? 0 : outcome.multiStarts,
        },
        fairness: rerollRejection.bestAnyOverall.worstPairDeviation,
        rerollTolerance,
        // applied gate reference: min(options.rerollBaselineWPD ?? Infinity,
        // this run's bestAnyWPD), probability-space worstPairDeviation
        rerollReferenceWPD,
        rerollRejected: true,
        rerollReason: 'no-alternative-within-tolerance',
        // legacy names kept; VALUES are probability-space worstPairDeviation
        // (predictWin units — identical to meta.scoreParts.fairness now)
        bestFairnessAny: rerollRejection.bestFairnessAny,
        bestFairnessNonExcluded: rerollRejection.bestFairnessNonExcluded,
        extensionHooks: {
          lockedPlayers: Array.isArray(constraints?.lockedPlayers)
            ? constraints.lockedPlayers.length
            : 0,
          captains: Array.isArray(constraints?.captains) ? constraints.captains.length : 0,
        },
      },
    };
  }

  // Final safety assertion: a mustSeparate violation in the returned groups is
  // a corrupt result (initial assignment and every search move are
  // constraint-filtered, so this should be unreachable) — fail loudly rather
  // than hand broken teams to the caller.
  if (mustSeparateSet) {
    for (const group of outcome.groups) {
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          if (mustSeparateSet.has(edgeKey(group[i].key, group[j].key))) {
            throw new Error('内部エラー: 探索結果がmustSeparate制約に違反しました');
          }
        }
      }
    }
  }

  // ---- output assembly -----------------------------------------------------
  const teamLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const enriched = outcome.groups.map((group) => {
    let strSum = 0;
    let muSum = 0;
    let sigSqSum = 0;
    for (const p of group) {
      strSum += p.strength;
      muSum += p.effMu;
      sigSqSum += p.effSigSq;
    }
    return {
      group,
      avg: strSum / group.length,
      avgMu: muSum / group.length,
      aggSigma: Math.sqrt(sigSqSum),
      lane: ctx.laneOptimization ? cachedTeamLanes(group, ctx.laneCache) : null,
    };
  });
  enriched.sort((a, b) => b.avg - a.avg);

  const teams = enriched.map(({ group, avg, avgMu, aggSigma, lane }, i) => {
    const sortedOut = group
      // key exposes the stable identity used by partitionSignature/mustSeparate
      // so callers can build valid excludePartitions signatures without
      // guessing the internal derivation (id-based vs 'n:'-prefixed names).
      .map((p) => {
        const assignedLane = lane?.assignments.get(p.key) ?? null;
        return {
          ...p.source,
          key: p.key,
          name: p.name,
          strength: p.strength,
          role: p.role,
          preferences: p.preferences,
          assignedLane,
          lanePreference: lane?.enabled ? laneMatchKind(p, assignedLane) : null,
        };
      })
      .sort((a, b) => b.strength - a.strength);
    const roles = [];
    const seenRoles = new Set();
    for (const p of sortedOut) {
      if (p.role && !seenRoles.has(p.role)) {
        seenRoles.add(p.role);
        roles.push(p.role);
      }
    }
    let total = 0;
    for (const p of sortedOut) total += p.strength;
    return {
      name: `Team ${teamLetters[i % teamLetters.length]}`,
      players: sortedOut,
      averageStrength: Number(avg.toFixed(2)),
      totalStrength: Number(total.toFixed(2)),
      averageMu: Number(avgMu.toFixed(4)),
      aggregateSigma: Number(aggSigma.toFixed(4)),
      roles,
      lanePreference: lane?.requested > 0
        ? {
            matched: lane.matched,
            total: lane.total,
            requested: lane.requested,
            firstChoice: lane.firstChoice,
            secondChoice: lane.secondChoice,
            penalty: lane.cost,
          }
        : null,
    };
  });

  // pairwise probabilities for every unordered team pair (fresh computation
  // from the final groups; same math as the search objective)
  const ratingsByTeam = enriched.map(({ group }) =>
    group.map((p) => ({ mu: p.effMu, sigma: p.effSigma }))
  );
  const pairwise = [];
  let worstPairDeviation = 0;
  for (let i = 0; i < ratingsByTeam.length; i += 1) {
    for (let j = i + 1; j < ratingsByTeam.length; j += 1) {
      const pA = pairwisePredictWin(ratingsByTeam[i], ratingsByTeam[j]);
      pairwise.push({ a: teams[i].name, b: teams[j].name, pA });
      const dev = Math.abs(pA - 0.5);
      if (dev > worstPairDeviation) worstPairDeviation = dev;
    }
  }

  const averages = enriched.map((e) => e.avgMu);
  const overallAverage = averages.reduce((sum, v) => sum + v, 0) / averages.length;
  const balanceDifferencePercent =
    averages.length > 1 && overallAverage !== 0
      ? Number((((Math.max(...averages) - Math.min(...averages)) / 2 / overallAverage) * 100).toFixed(2))
      : 0;

  const lanePreference = ctx.laneOptimization
    ? enriched.reduce(
        (summary, item) => {
          summary.matched += item.lane.matched;
          summary.total += item.lane.total;
          summary.requested += item.lane.requested;
          summary.firstChoice += item.lane.firstChoice;
          summary.secondChoice += item.lane.secondChoice;
          summary.penalty += item.lane.cost;
          return summary;
        },
        { matched: 0, total: 0, requested: 0, firstChoice: 0, secondChoice: 0, penalty: 0 }
      )
    : null;
  const overallLanePreference = lanePreference?.requested > 0 ? lanePreference : null;

  let quality = null;
  if (options.computeQuality) {
    const ratingsForQuality = enriched.map(({ group }) =>
      group.map((p) => ({ mu: p.mu ?? p.strength, sigma: p.sigma ?? RATING_CONFIG.SIGMA0 }))
    );
    quality = matchQuality(ratingsForQuality);
  }

  const optimizerElapsedMs = Number(elapsedMs.toFixed(1));
  const meta = {
    method,
    evaluated: method === 'exact' ? outcome.evaluated : outcome.multiStarts,
    elapsedMs: optimizerElapsedMs,
    sizes,
    weights: resolvedOptions.weights,
    seed: resolvedOptions.seed,
    partitionEstimate,
    optimizer: {
      type: method,
      iterations: method === 'exact' ? outcome.evaluated : outcome.iterations,
      elapsedMs: optimizerElapsedMs,
      multiStarts: method === 'exact' ? 0 : outcome.multiStarts,
    },
    fairness: worstPairDeviation,
    rerollTolerance,
    // lexicographic parts of the chosen solution: fairness is the true
    // probability-space worstPairDeviation (same value as meta.fairness /
    // overall.worstPairDeviation), secondary the weighted balance sum
    scoreParts: { fairness: outcome.parts.fairness, secondary: outcome.parts.secondary },
    // set only when exclusions were active and the rerolled solution passed
    // the tolerance gate (meta.rerollRejected covers the complementary case;
    // the retired degraded-fallback flag meta.rerollExhausted was removed).
    // rerollReferenceWPD echoes the applied gate reference (probability-space
    // worstPairDeviation): min(options.rerollBaselineWPD ?? Infinity, this
    // run's bestAnyWPD).
    ...(excludePartitionSet !== null
      ? { rerollAccepted: true, rerollReferenceWPD }
      : {}),
    extensionHooks: {
      lockedPlayers: Array.isArray(constraints?.lockedPlayers) ? constraints.lockedPlayers.length : 0,
      captains: Array.isArray(constraints?.captains) ? constraints.captains.length : 0,
    },
  };

  return {
    teams,
    overall: {
      pairwise,
      worstPairDeviation,
      lanePreference: overallLanePreference,
    },
    quality,
    balanceDifferencePercent,
    meta,
  };
}
