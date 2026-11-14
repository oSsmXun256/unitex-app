/**
 * Pokémon UNITE rank spec v2.
 *
 * Tiers Beginner..Ultra each hold Classes 5 (lowest) .. 1 (highest).
 * Master is measured in MP 0..999 and Legend in MP >= 1000.
 * Dependency-free so browser code can import it directly, like core/models.js.
 */

export const RANK_TIERS = Object.freeze([
  'Beginner',
  'Great',
  'Expert',
  'Veteran',
  'Ultra',
  'Master',
  'Legend',
]);

export const RANK_CLASS_MIN = 1;
export const RANK_CLASS_MAX = 5;
export const MASTER_POINTS_MAX = 999;
export const LEGEND_POINTS_MIN = 1000;

/** Number of tiers that use classes (Beginner..Ultra). Doubles as the rankScore step. */
const CLASS_TIER_COUNT = 5;

/**
 * Index among the class-bearing tiers: Beginner=0 .. Ultra=4.
 * Returns null for Master/Legend/unknown ranks.
 * @param {string} rank
 * @returns {number|null}
 */
export function tierIndex(rank) {
  const index = RANK_TIERS.indexOf(rank);
  return index >= 0 && index < CLASS_TIER_COUNT ? index : null;
}

/**
 * True iff rank is Beginner..Ultra and rankClass is an integer 1..5.
 * @param {string} rank
 * @param {unknown} rankClass
 * @returns {boolean}
 */
export function isValidRankClass(rank, rankClass) {
  return (
    tierIndex(rank) !== null &&
    Number.isInteger(rankClass) &&
    rankClass >= RANK_CLASS_MIN &&
    rankClass <= RANK_CLASS_MAX
  );
}

/**
 * Validate the rank / rankClass / rankPoints combination. Conflicts are
 * reported as errors and never auto-corrected.
 * @param {{ rank?: string|null, rankClass?: number|null, rankPoints?: number|null }} fields
 * @returns {{ errors: Array<{field: string, message: string}>, warnings: Array<{field: string, message: string}> }}
 */
export function validateRankFields({ rank, rankClass, rankPoints }) {
  const errors = [];
  const warnings = [];
  const hasRank = typeof rank === 'string' && rank !== '';
  const hasClass = rankClass !== null && rankClass !== undefined;
  const hasPoints = rankPoints !== null && rankPoints !== undefined;

  if (!hasRank) {
    if (hasClass) {
      errors.push({ field: 'rank_class', message: 'rank_classを入力する場合はランクの指定が必要です' });
    }
    if (hasPoints) {
      warnings.push({ field: 'rank_points', message: 'ランク未指定のポイントは無視されます' });
    }
    return { errors, warnings };
  }

  if (rank === 'Master' || rank === 'Legend') {
    if (hasClass) {
      errors.push({
        field: 'rank_class',
        message: `${rank}にクラスは存在しません。ポイント(MP)で指定してください`,
      });
    }
    if (hasPoints) {
      const inRange =
        rank === 'Master'
          ? Number.isInteger(rankPoints) && rankPoints >= 0 && rankPoints <= MASTER_POINTS_MAX
          : Number.isInteger(rankPoints) && rankPoints >= LEGEND_POINTS_MIN;
      if (!inRange) {
        const expected = rank === 'Master' ? '0〜999' : '1000以上';
        errors.push({
          field: 'rank_points',
          message: `${rank}のMPは${expected}です（入力値: ${rankPoints}）。ランクとの不整合を確認してください`,
        });
      }
    }
    return { errors, warnings };
  }

  if (tierIndex(rank) === null) {
    // Unknown rank is already reported by the caller's rank normalization.
    return { errors, warnings };
  }
  if (hasClass && !isValidRankClass(rank, rankClass)) {
    errors.push({
      field: 'rank_class',
      message: `${rank}のクラスは1〜5の整数で指定してください: ${rankClass}`,
    });
  }
  if (hasPoints) {
    errors.push({
      field: 'rank_points',
      message: `${rank}にはポイント(MP)は存在しません。クラスで指定してください`,
    });
  }
  return { errors, warnings };
}

/**
 * Merge legacy free-form rating into v2 rankPoints.
 * @param {{ rating?: number|null, rankPoints?: number|null }} fields
 * @returns {{ value: number|null, conflict: boolean }} conflict=true when both are present and numerically unequal (value is null then)
 */
export function mergeLegacyRating({ rating, rankPoints }) {
  const hasRating = rating !== null && rating !== undefined;
  const hasPoints = rankPoints !== null && rankPoints !== undefined;
  if (hasRating && hasPoints) {
    return Number(rating) === Number(rankPoints)
      ? { value: Number(rankPoints), conflict: false }
      : { value: null, conflict: true };
  }
  if (hasRating) return { value: Number(rating), conflict: false };
  if (hasPoints) return { value: Number(rankPoints), conflict: false };
  return { value: null, conflict: false };
}

/**
 * Progress metric used to seed the initial rating.
 *
 * Beginner..Ultra: tierIndex * 5 + classProgress (Class5→0 .. Class1→4).
 * A missing rankClass assumes Class3 (progress 2), the promotion midpoint.
 * Master: 25 + points/1000 * 5 (0..999 → 25..29.995).
 * Legend: 30 + 2 * log2(1 + (points-1000)/500), with no cap.
 * Returns null for unknown ranks.
 *
 * @param {string} rank
 * @param {number|null} rankClass
 * @param {number|null} rankPoints
 * @returns {number|null}
 */
export function rankScore(rank, rankClass, rankPoints) {
  const index = tierIndex(rank);
  if (index !== null) {
    const classProgress = isValidRankClass(rank, rankClass) ? RANK_CLASS_MAX - rankClass : 2;
    return index * CLASS_TIER_COUNT + classProgress;
  }
  if (rank === 'Master') {
    return 25 + ((rankPoints ?? 0) / 1000) * 5;
  }
  if (rank === 'Legend') {
    const extra = Math.max(0, (rankPoints ?? LEGEND_POINTS_MIN) - LEGEND_POINTS_MIN);
    return 30 + 2 * Math.log2(1 + extra / 500);
  }
  return null;
}
