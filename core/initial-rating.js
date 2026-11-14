/**
 * 初期レート算定(v2仕様)。
 *
 * OCR等で取得した外部スタッツ(ランク / Master・Legend RP / 勝率 / 試合数)は
 * 初期μの「加速」にのみ使用する。UNITEランク=実力ではないため、σは常に既定値
 * (core/rating.js の SIGMA0)とし、自己申告データで不確実性を下げない。
 *
 * v2 式(定数はすべて INITIAL_RATING_CONFIG から導出):
 *   1. currentScore=rankScore(rank, class, points)
 *      peakScore=rankScore(peakRank, peakClass, peakPoints) (未指定時currentScore)
 *      effectiveScore=0.60×currentScore+0.40×peakScore
 *      (core/rank-model.js 実装。BeginnerC5=0 … UltraC1=24、
 *       Master=25+RP×0.005(最大29.995)、Legend=30+2·log2(1+(RP-1000)/500))
 *   2. rankMu(score) = BASE_MU + MU_PER_RANK_SCORE × score
 *   3. shrunkWinRate(winRate, battles) = 50 + (winRate-50) × battles/(battles+34000/23)
 *      (勝率を試合数でベイズ収縮。勝率null→50%、試合数null→信頼度0→50%)
 *   4. winAdjustment(shrunk) = clamp((shrunk-50) × 0.10, -2.5, +2.5)
 *   5. 初期μ = (rank既知時: rankMu / 不明時: MU0) + winAdjustment(σは常にSIGMA0)
 *
 * 不明ランクの扱い(v2レビュー修正・本モジュール独自の決定・レビュー否認可能):
 *   ランクが null / 未認識の場合、ランクスコアを仮定せず core/rating.js の
 *   中立prior MU0 = 25 をそのまま基礎μとする(旧実装のスコア12=ExpertC3相当
 *   基礎μ23.6 を置き換え)。
 *   レーダー上の位置: ExpertC1(スコア14→24.70) < MU0=25 < VeteranC5(スコア15→25.25)
 *   すなわち Veteran帯直下。旧23.6(Expert帯中央)よりやや高めの中立値である。
 *
 * 勝率のみの入力(rankなし)の場合:
 *   基礎μ = MU0(25) を起点に、通常どおり winAdjustment(shrunkWinRate(...)) のみ
 *   加算する。基準点はMU0相対である。
 *
 * 詳細は docs/rating-system.md §5 を参照。このモジュールは式だけ差し替え可能な
 * よう意図的に隔離されている。
 */
import { RATING_CONFIG } from './rating.js';
import { rankScore } from './rank-model.js';

export const INITIAL_RATING_CONFIG = Object.freeze({
  BASE_MU: 17,
  MU_PER_RANK_SCORE: 0.55,
  MASTER_SCORE_BASE: 25,
  MASTER_SCORE_PER_MP: 5 / 1000,
  LEGEND_SCORE_BASE: 30,
  LEGEND_LOG_DIVISOR_MP: 500,
  CURRENT_RANK_WEIGHT: 0.6,
  PEAK_RANK_WEIGHT: 0.4,
  WINRATE_SHRINK_BATTLES: 34_000 / 23,
  WINRATE_ADJUSTMENT_SCALE: 0.1,
  WINRATE_ADJUSTMENT_ABS_MAX: 2.5,
});

const { SIGMA0, MU0 } = RATING_CONFIG;

/**
 * ランクスコア → 基礎μ。
 * @param {number} score rankScore() の戻り値
 * @returns {number}
 */
export function rankMu(score) {
  const { BASE_MU, MU_PER_RANK_SCORE } = INITIAL_RATING_CONFIG;
  return BASE_MU + MU_PER_RANK_SCORE * score;
}

/**
 * 勝率を試合数の信頼度でベイズ収縮する。
 * 試合数が多いほど申告勝率をそのまま信じ、少ないほど 50% へ寄せる。
 * @param {number|null} winRate 表示勝率(%)
 * @param {number|null} battles 表示試合数(null→信頼度0)
 * @returns {number} 収縮後の勝率(%)
 */
export function shrunkWinRate(winRate, battles) {
  if (winRate === null || !Number.isFinite(Number(winRate))) return 50;
  const n = Number(battles);
  const safeBattles = Number.isFinite(n) && n > 0 ? n : 0;
  const reliability =
    safeBattles / (safeBattles + INITIAL_RATING_CONFIG.WINRATE_SHRINK_BATTLES);
  return 50 + (Number(winRate) - 50) * reliability;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * 収縮後勝率 → μ補正(±WINRATE_ADJUSTMENT_ABS_MAX で制限)。
 * @param {number} shrunk shrunkWinRate() の戻り値
 * @returns {number}
 */
export function winAdjustment(shrunk) {
  const { WINRATE_ADJUSTMENT_SCALE, WINRATE_ADJUSTMENT_ABS_MAX } =
    INITIAL_RATING_CONFIG;
  return clamp(
    (shrunk - 50) * WINRATE_ADJUSTMENT_SCALE,
    -WINRATE_ADJUSTMENT_ABS_MAX,
    WINRATE_ADJUSTMENT_ABS_MAX,
  );
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * @typedef {Object} InitialRatingEntry
 * @property {string|null} [rank] UNITEランク名(models.js RANKS準拠)
 * @property {number|string|null} [rankClass] クラス('1'〜'5' 等 / rank_class エイリアス)
 * @property {number|null} [rankPoints] Master/Legend RP(rank_points エイリアス)
 * @property {number|null} [rating] 旧フィールド(rank_points未指定時はRPとして使用)
 * @property {string|null} [peakRank] 全期間最高ランク(peak_rank エイリアス)
 * @property {number|string|null} [peakRankClass] 最高ランクのクラス(peak_rank_class エイリアス)
 * @property {number|null} [peakRankPoints] 最高ランクのMP(peak_rank_points エイリアス)
 * @property {number|null} [winRate] 表示勝率 %(win_rate エイリアス)
 * @property {number|null} [battles] 表示試合数
 */

/**
 * 外部スタッツから初期レートを算出する。
 *
 * @param {InitialRatingEntry} [entry]
 * @returns {{ mu: number, sigma: number, rationale: string[] }}
 */
export function computeInitialRating(entry = {}) {
  const rationale = [];

  const rank =
    typeof entry.rank === 'string' && entry.rank.length > 0 ? entry.rank : null;
  const rankClass = entry.rankClass ?? entry.rank_class ?? null;
  // 旧フィールド rating は rankPoints が無い場合のみ RP として扱う。
  const rankPoints = firstNumber(entry.rankPoints, entry.rank_points) ?? firstNumber(entry.rating);

  const currentScore = rank === null ? null : rankScore(rank, rankClass, rankPoints);
  const peakRank = entry.peakRank ?? entry.peak_rank ?? null;
  const peakRankClass = entry.peakRankClass ?? entry.peak_rank_class ?? null;
  const peakRankPoints = firstNumber(entry.peakRankPoints, entry.peak_rank_points);
  const peakScore = peakRank ? rankScore(peakRank, peakRankClass, peakRankPoints) : currentScore;
  const effectiveScore =
    currentScore === null
      ? null
      : INITIAL_RATING_CONFIG.CURRENT_RANK_WEIGHT * currentScore +
        INITIAL_RATING_CONFIG.PEAK_RANK_WEIGHT * (peakScore ?? currentScore);
  const muBase = effectiveScore === null ? MU0 : rankMu(effectiveScore);

  if (effectiveScore === null) {
    rationale.push(
      `ランク情報なしのため中立prior(MU0)を使用 → 基礎μ=${round2(muBase)}(あくまで加速用の事前分布)`,
    );
  } else {
    rationale.push(
      `現在ランクスコア ${round2(currentScore)} / 全期間最高 ${round2(peakScore ?? currentScore)} → 実効スコア ${round2(effectiveScore)} → 基礎μ=${round2(muBase)}(あくまで加速用の事前分布)`,
    );
  }

  const winRate = firstNumber(entry.winRate, entry.win_rate);
  const battles = firstNumber(entry.battles);
  const shrunk = shrunkWinRate(winRate, battles);
  const adjustment = winAdjustment(shrunk);

  if (winRate !== null) {
    const battlesLabel = battles === null ? '試合数不明' : `${battles}戦`;
    const sign = adjustment >= 0 ? '+' : '';
    rationale.push(
      `勝率 ${winRate}% (${battlesLabel}) → 信頼度収縮後 ${round2(shrunk)}% → μ補正 ${sign}${round2(adjustment)}`,
    );
  }

  const mu = muBase + adjustment;

  // σは常に既定値: 自己申告では不確実性を下げない。
  rationale.push(`σは常に既定値(${SIGMA0.toFixed(3)}): 自己申告では不確実性を下げない`);

  return { mu, sigma: SIGMA0, rationale };
}
