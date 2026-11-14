/**
 * 画面タイプ判定: 入力画像が対応済みUniteAPIプロフィール画面かを検証する。
 *
 * アンカーROI(固定位置の特徴的なテキスト)をOCRし、期待文字列との
 * 類似度で判定する。confidenceが低い場合は誤った画面を無理にOCRせず、
 * ユーザーへ「対応しているプロフィール画面を検出できません」を返す。
 *
 * DOMに依存しないスコア計算は pure 関数として分離し、Node unit testからも検証する。
 */

import { levenshteinSimilarity } from './text-utils.js';

/** アンカー一致とみなす類似度の下限 */
const MATCH_SIMILARITY = 0.6;
/** 画面判定OKの最低スコア(一致アンカー数/総アンカー数) */
export const SCREEN_ACCEPT_SCORE = 0.5;

/**
 * アンカーOCR結果のスコアを計算する。
 * @param {Array<{key:string, anchor:string, text:string, confidence:number}>} anchorResults
 * @returns {{ score: number, matched: number, total: number, details: Array<Object> }}
 */
export function scoreScreenAnchors(anchorResults) {
  const details = anchorResults.map((result) => {
    const similarity = levenshteinSimilarity(
      String(result.text ?? '').toUpperCase().replace(/\s+/g, ' ').trim(),
      String(result.anchor ?? '').toUpperCase()
    );
    return {
      key: result.key,
      anchor: result.anchor,
      text: result.text,
      similarity: Number(similarity.toFixed(3)),
      matched: similarity >= MATCH_SIMILARITY,
    };
  });
  const matched = details.filter((d) => d.matched).length;
  const total = details.length || 1;
  return { score: matched / total, matched, total, details };
}

export function isSupportedScreen(anchorScore) {
  return anchorScore.score >= SCREEN_ACCEPT_SCORE && anchorScore.matched >= 2;
}

/**
 * levenshtein類似度(0..1)。text-utils.js へ委譲(テスト用にここでもexport)。
 */
export { levenshteinSimilarity };
