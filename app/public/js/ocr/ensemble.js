/**
 * マルチ候補アンサンブル: 同一ROIの複数crop/前処理バリアントから
 * セマンティック妥当性ボーナス付きで最良候補を選ぶ(pure関数のみ)。
 *
 * 候補は { text, confidence, source } (source: standard/tight/wide/contrast/det)。
 * final score = confidence + semanticBonus(mode)。
 * tie-break: 長いテキスト → source優先度(det > standard > tight > wide > contrast)。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

import { parseNumericText } from './numeric.js';
import { parseRankZone, RANK_ZONE_REGEXES } from './rank-zone.js';

/** source優先度(小さいほど優先) */
export const SOURCE_PRIORITY = Object.freeze(['det', 'standard', 'tight', 'wide', 'contrast']);

const MODE_BONUS = Object.freeze({
  numeric: 0.08,
  id: 0.05,
  text: 0.03,
  name: 0.03,
  rank: 0.1,
  mp: 0.1,
});

/**
 * モードごとのセマンティック妥当性ボーナス(0..0.1)。
 * @param {string} text
 * @param {'numeric'|'id'|'text'|'name'|'rank'|'mp'|string} mode
 * @returns {number}
 */
export function semanticBonus(text, mode = 'text') {
  const value = String(text ?? '');
  switch (mode) {
    case 'numeric': {
      const parsed = parseNumericText(value);
      return parsed.value !== null && !parsed.hadSuffix ? MODE_BONUS.numeric : 0;
    }
    case 'id':
      return /^#[A-Z0-9]{5,12}$/i.test(value.trim()) ? MODE_BONUS.id : 0;
    case 'rank': {
      const zone = parseRankZone([value]);
      return zone.tier ? MODE_BONUS.rank : 0;
    }
    case 'mp': {
      const match = RANK_ZONE_REGEXES.mp.exec(value.normalize('NFKC'));
      if (!match) return 0;
      const points = parseNumericText(match[1]);
      return points.value !== null ? MODE_BONUS.mp : 0;
    }
    case 'text':
    case 'name':
      return value.trim().length >= 2 ? MODE_BONUS.text : 0;
    default:
      return 0;
  }
}

function sourceRank(candidate) {
  const index = SOURCE_PRIORITY.indexOf(candidate?.source);
  return index === -1 ? SOURCE_PRIORITY.length : index;
}

/**
 * 候補配列から最良の1つを選ぶ。
 * 空テキスト(空白のみ含む)候補は無視する(空読みが高confidenceでも採用させない)。
 * @param {Array<{text:string, confidence:number, source:string}>} candidates
 * @param {{ mode?: string, expected?: string|null }} [options] expectedは将来のピン留め用(未使用)
 * @returns {({text:string, confidence:number, source:string, score:number, bonus:number}|null)}
 */
export function selectBestCandidate(candidates, { mode = 'text', expected = null } = {}) {
  void expected;
  const list = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && typeof c.text === 'string' && c.text.trim() !== ''
  );
  if (!list.length) return null;

  let best = list[0];
  let bestBonus = semanticBonus(best.text, mode);
  let bestScore = (Number(best.confidence) || 0) + bestBonus;

  for (const candidate of list.slice(1)) {
    const bonus = semanticBonus(candidate.text, mode);
    const score = (Number(candidate.confidence) || 0) + bonus;
    const longerText =
      candidate.text.length === best.text.length
        ? false
        : candidate.text.length > best.text.length;
    const wins =
      score > bestScore ||
      (score === bestScore &&
        (longerText || (candidate.text.length === best.text.length && sourceRank(candidate) < sourceRank(best))));
    if (wins) {
      best = candidate;
      bestScore = score;
      bestBonus = bonus;
    }
  }

  return { ...best, score: bestScore, bonus: bestBonus };
}

/**
 * det-assist候補({ text, confidence })から最良の1つを選ぶ純粋セレクタ。
 *
 * スコアはconfidence単独。decodeCtc由来の候補にはdetスコアが存在しないため、
 * 別スコアとの乗算で候補を選ぶと全候補が同点になる。confidenceは非finiteを0
 * として扱う。tie-break: 長いテキスト → より前のindex。
 *
 * @param {Array<{text?: string, confidence?: number}>} candidates
 * @returns {Object|null} 勝者候補(入力オブジェクトそのもの)。空/不正入力はnull
 */
export function pickDetCandidate(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let index = 0; index < list.length; index += 1) {
    const candidate = list[index];
    const confidence = Number.isFinite(candidate?.confidence) ? candidate.confidence : 0;
    const longerText =
      bestIndex >= 0 &&
      String(candidate?.text ?? '').length > String(list[bestIndex]?.text ?? '').length;
    if (confidence > bestScore || (confidence === bestScore && longerText)) {
      bestScore = confidence;
      bestIndex = index;
    }
  }
  return bestIndex >= 0 ? list[bestIndex] : null;
}
