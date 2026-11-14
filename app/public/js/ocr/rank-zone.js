/**
 * ランクゾーン(tier行+その下のMP行)の純粋パースとMP数値の再読み取り。
 *
 * プロフィール右側のランク表示は画面ティアで行構成が変わる:
 *   - Ultra:      "Ultra: Class 5" の1行
 *   - Master:     "Master" + "527 MP"
 *   - Legend:     "Legend" + "3,004 MP" (+ さらに下に "33x Master" 等のカウント行)
 *
 * カウント行("33x Master")はtier語を含むため、tier検出の前に必ず除外する
 * (これを怠るとLegend画面でtier=Masterと誤判定する)。
 * ただしcombined count+MP行("33x Master 3,004 MP")はtierにはならない一方で、
 * リテラルMPトークンを要求するポイント抽出の供給源にはなる(O)。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

import { TIER_ALIASES, parseNumericText } from './numeric.js';

/** MP数値再読み取り用のrecホワイトリスト(数字+カンマのみ。MP語自体は読ませない) */
export const MP_WHITELIST = '0123456789,';

/** tier語(カウント行判定用。numeric.js TIER_ALIASES の英字別名と整合) */
const COUNT_TIER_WORD = '(?:masters?|legends?)';

/** ランクゾーン解析用正規表現(テストから参照するためexport)。行はNFKC済み前提 */
export const RANK_ZONE_REGEXES = Object.freeze({
  /** "Ultra: Class 5" / "class 3" */
  class: /\bclass\s*([1-5])\b/i,
  /** "3,004 MP" 等。ポイントは必ずMPトークンを要求する(裸の数字はポイントにしない) */
  mp: /([0-9][0-9,\uFF0C]*)\s*(?:mp|ｍｐ)\b/i,
  /**
   * カウント行: 現rankでもポイントでもない行。
   *  - 先頭トークンが "33x" / "x33" 形態 + 行内にtier語 ("33x Master 2" / "33x Masters" / "x33 Master")
   *  - 行内どこかの "N x ..." にtier語が後続 ("Total 33x Master")
   *  - 旧来の単独形: "2 Master"
   * 正規のtier行 ("Master" / "Legend") や "Class N" 行は先頭が数字/xでないため不該合。
   */
  countLine: new RegExp(
    '^(?:\\d+\\s*[xX\\u00D7]|[xX\\u00D7]\\s*\\d+).*\\b(?:' + COUNT_TIER_WORD + ')\\b' +
      '|^.*\\d+\\s*[xX\\u00D7].*\\b(?:' + COUNT_TIER_WORD + ')\\b' +
      '|^\\d+\\s*(?:' + COUNT_TIER_WORD + ')\\s*$',
    'i'
  ),
});

/** カウント行判定の正規表現(RANK_ZONE_REGEXES.countLine の直接参照用エイリアス) */
export const COUNT_LINE_PATTERN = RANK_ZONE_REGEXES.countLine;

/** MP数値再読み取りの受容パターン: NFKC+空白除去後に「先頭数字+数字/カンマのみ」 */
export const MP_DIGITS_PATTERN = /^[0-9][0-9,\uFF0C]*$/;

/** MPポイント表示を持つティア。この層ではMPトークンの読み取り成否に依存せず再読み取りを行う */
export const MP_POINT_TIERS = Object.freeze(['Master', 'Legend']);

/** テキストがカウント行("33x Master"等)か(NFKC正規化済み判定)。 */
export function isCountLineText(text) {
  return COUNT_LINE_PATTERN.test(cleanZoneLine(text));
}

/**
 * テキストがMPトークン("N MP"等)を含むか(NFKC正規化済み判定)。
 * MPトークンを必須とするため裸の"33x"等は常にfalse(O要件: 裸カウントは
 * ポイント化しない)。combined count+MP行の判定に使う。
 */
export function hasMpTokenText(text) {
  return RANK_ZONE_REGEXES.mp.test(cleanZoneLine(text));
}

/**
 * 再読み取りテキストがMP数値として受容できるか:
 * NFKC正規化+空白除去後に /^[0-9][0-9,]*$/ を満たすこと(先頭数字必須)。
 * "MP527" や ",527" 等は捏造防止のため拒否する。
 */
export function isValidMpDigitsText(raw) {
  const stripped = String(raw ?? '').normalize('NFKC').replace(/\s+/g, '');
  return MP_DIGITS_PATTERN.test(stripped);
}

const TIER_INDEX = new Map(TIER_ALIASES.map(([canonical, aliases], i) => [canonical, { index: i, aliases }]));

/** 行の正規化(NFKC + 空白折り畳み)。pipelineのMP行特定からも再利用される */
export function cleanZoneLine(line) {
  return String(line ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function tierOfLine(line) {
  const lower = line.toLowerCase();
  for (const [canonical, aliases] of TIER_ALIASES) {
    if (aliases.some((alias) => lower.includes(alias))) return canonical;
  }
  return null;
}

/**
 * ゾーン行をtier行/sub行/その他に分解する。
 * @param {string[]} lines det由来の行テキスト配列
 * @returns {{ tierLine: string|null, subLine: string|null, extraLines: string[], countLines: string[], tier: string|null }}
 */
export function splitRankZoneLines(lines) {
  const cleaned = (Array.isArray(lines) ? lines : []).map(cleanZoneLine).filter(Boolean);
  const countLines = [];
  const contentLines = [];
  for (const line of cleaned) {
    if (RANK_ZONE_REGEXES.countLine.test(line)) countLines.push(line);
    else contentLines.push(line);
  }

  let tierIndex = -1;
  let tierLine = null;
  let tier = null;
  for (let i = 0; i < contentLines.length; i += 1) {
    const found = tierOfLine(contentLines[i]);
    if (found) {
      tier = found;
      tierLine = contentLines[i];
      tierIndex = i;
      break;
    }
  }

  let subLine = null;
  if (tierIndex >= 0) {
    subLine = contentLines[tierIndex + 1] ?? contentLines.find((_, i) => i !== tierIndex) ?? null;
  }

  const extraLines = contentLines.filter((line, i) => line !== tierLine && line !== subLine);
  return { tierLine, subLine, extraLines, countLines, tier };
}

function normalizePointsText(raw) {
  const digits = String(raw ?? '').replace(/[,\uFF0C]/g, '');
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

function confidenceHintFor(tier, rankClass, rankPoints, warningCount) {
  let score = tier ? 0.7 : 0.25;
  if (rankClass != null) score += 0.15;
  if (rankPoints != null) score += 0.15;
  score -= Math.min(0.45, warningCount * 0.15);
  score = Math.min(1, Math.max(0, score));
  if (score >= 0.75) return 'high';
  if (score >= 0.45) return 'medium';
  return 'low';
}

/**
 * ランクゾーン行配列を { rank(tier), rankClass, rankPoints, warnings[] } へパースする。
 *
 * - tier: カウント行を除外した上で最初にtier別名を含む行
 * - class: tier行またはsub行の /class\s*([1-5])/
 * - rankPoints: sub行(見つからなければ他行)の「数字+MPトークン」。裸数字は決してポイントにならない
 * - カウント行のみがtier語を含む場合: tier=null + 警告 'rank-line-ambiguous'
 * - tierあり・classもpointsも無し: 警告 'mp-not-read' (Master/LegendでMP非読取)
 *
 * @param {string[]} lines
 * @returns {{ rank: string|null, tier: string|null, rankClass: number|null, rankPoints: number|null,
 *             tierLine: string|null, subLine: string|null, extraLines: string[],
 *             confidenceHint: 'high'|'medium'|'low', warnings: string[] }}
 */
export function parseRankZone(lines) {
  const warnings = [];
  const { tierLine, subLine, extraLines, countLines, tier } = splitRankZoneLines(lines);

  for (const line of countLines) warnings.push(`count-line-ignored:${line}`);
  if (countLines.length > 0 && !tier) warnings.push('rank-line-ambiguous');

  let rankClass = null;
  for (const target of [tierLine, subLine]) {
    if (!target) continue;
    const match = RANK_ZONE_REGEXES.class.exec(target);
    if (match) {
      rankClass = Number(match[1]);
      break;
    }
  }

  let rankPoints = null;
  // O: ポイント抽出はカウント行も含めた全行をMPトークン付きで走査する。
  // combined行("33x Master 3,004 MP")はtierには決してならないが、MPトークンを
  // 持つためポイント供給源になる。正規表現がリテラルMPトークンを要求するため
  // 裸の"33x"や"33x Master 2"は決してポイントにならない。
  // 優先順は従来どおり sub → tier → extra → count(count行は最後のフォールバック)。
  const mpTargets = [subLine, tierLine, ...extraLines, ...countLines].filter(Boolean);
  for (const target of mpTargets) {
    const match = RANK_ZONE_REGEXES.mp.exec(target);
    if (match) {
      rankPoints = normalizePointsText(match[1]);
      if (rankPoints != null) break;
    }
  }

  if (tier && rankClass == null && rankPoints == null) warnings.push('mp-not-read');

  return {
    rank: tier,
    tier,
    rankClass,
    rankPoints,
    tierLine,
    subLine,
    extraLines,
    confidenceHint: confidenceHintFor(tier, rankClass, rankPoints, warnings.length),
    warnings,
  };
}

/**
 * MPトークン付きテキストからポイント値を取り出す(zone-text側の比較用)。
 * @returns {{ text: string, value: number|null }}
 */
export function parseMpToken(raw) {
  const text = cleanZoneLine(raw);
  const match = RANK_ZONE_REGEXES.mp.exec(text);
  return { text, value: match ? normalizePointsText(match[1]) : null };
}

/**
 * ホワイトリスト(数字+カンマ)制限下のrec出力から整数を取り出す。
 * @returns {number|null}
 */
export function parseDigitsText(raw) {
  const digits = String(raw ?? '').normalize('NFKC').replace(/[,\uFF0C\s]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

/**
 * MP行(または任意の候補ボックス)を数字+カンマホワイトリストで再読み取りする。
 * IOは注入される(pipelineがcrop/recを実施、この関数はpure保てる)。
 *
 * @param {{x:number,y:number,width:number,height:number}} lineBox det由来のソース座標ボックス
 * @param {{ cropAndRec: (box: Object, whitelist: string|null, recOptions?: Object) => Promise<{text:string,confidence:number}>,
 *           recOptions?: Object }} io recへ渡す追加オプション(contrast boost等)は任意で転送される
 * @returns {Promise<{ text: string, confidence: number, value: number|null }>}
 */
export async function readMpLine(lineBox, io) {
  const cropAndRec = io?.cropAndRec;
  if (typeof cropAndRec !== 'function') {
    throw new TypeError('readMpLine: io.cropAndRec(box, whitelist) required');
  }
  const box = {
    x: Math.round(lineBox?.x ?? 0),
    y: Math.round(lineBox?.y ?? 0),
    width: Math.max(1, Math.round(lineBox?.width ?? 1)),
    height: Math.max(1, Math.round(lineBox?.height ?? 1)),
  };
  const result = await cropAndRec(box, MP_WHITELIST, io?.recOptions);
  const text = String(result?.text ?? '').trim();
  const confidenceRaw = Number(result?.confidence);
  return {
    text,
    confidence: Number.isFinite(confidenceRaw) ? confidenceRaw : 0,
    value: parseDigitsText(text),
  };
}

/**
 * MP数値再読み取りの候補ボックスをdet結果(box↔text対)から純粋選択する。
 *
 * ルール:
 *  - tier行のボックスそのもの(tierLineBoxと同一/同座標)は除外
 *  - 純カウント行("33x Master"等、MPトークン無しのカウント行)は除外。
 *    ただしcombined count+MP行("33x Master 3,004 MP"等、MPトークンを持つ行)は
 *    再読み取り候補に含める(O)。'33x'がポイント化しない保証は、MPトークン要求
 *    (parseRankZone)+数字/カンマ受容パターン(isValidMpDigitsText)の下流で維持される
 *  - NFKCテキスト走査で数字を1つも含まないボックスは除外
 *  - center-yがtier行の縦スパン内にあるボックスは除外
 *  - ゾーン下部12%(Claimプロファイル混入帯)はハード排除せず減点(後方優先)
 *  - ソート: [hasNumericContent desc, 下部帯 asc, yDistanceFromTier asc] 後3件に上限
 *
 * @param {Array<{ text: string, box: {x:number,y:number,width:number,height:number} }>} detLines det行(box↔text保持)
 * @param {{x:number,y:number,width:number,height:number}|null} tierLineBox tier行ボックス
 * @param {{ zoneBox?: {x:number,y:number,width:number,height:number} }} [options]
 * @returns {Array<{x:number,y:number,width:number,height:number}>} 候補ボックス(最大3)
 */
export function selectMpCandidateBoxes(detLines, tierLineBox, { zoneBox } = {}) {
  const entries = Array.isArray(detLines) ? detLines : [];
  const sameBox = (a, b) =>
    Math.round(a.x) === Math.round(b.x) &&
    Math.round(a.y) === Math.round(b.y) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.height) === Math.round(b.height);

  const tierSpan = tierLineBox && Number.isFinite(tierLineBox.y) && Number.isFinite(tierLineBox.height)
    ? { top: tierLineBox.y, bottom: tierLineBox.y + tierLineBox.height }
    : null;
  const tierAnchorY = tierSpan ? (tierSpan.top + tierSpan.bottom) / 2 : null;
  const zoneBottomThreshold =
    zoneBox && Number.isFinite(zoneBox.y) && Number.isFinite(zoneBox.height)
      ? zoneBox.y + zoneBox.height * 0.88
      : null;

  const candidates = [];
  for (const entry of entries) {
    const box = entry?.box;
    const text = typeof entry?.text === 'string' ? entry.text : '';
    if (
      !box ||
      ![box.x, box.y, box.width, box.height].every((v) => Number.isFinite(v)) ||
      box.width <= 0 ||
      box.height <= 0
    ) continue;
    const cleaned = cleanZoneLine(text);
    if (!cleaned || !/[0-9]/.test(cleaned.normalize('NFKC'))) continue;
    // O: 除外するのはMPトークンを持たない純カウント行のみ。combined count+MP行は
    // MP数値再読み取りの正当な候補(ホワイトリストrecで"3,004"だけが読める)
    if (isCountLineText(cleaned) && !hasMpTokenText(cleaned)) continue;
    if (tierLineBox && sameBox(box, tierLineBox)) continue;
    const centerY = box.y + box.height / 2;
    if (tierSpan && centerY >= tierSpan.top && centerY <= tierSpan.bottom) continue;
    const lowPriority = zoneBottomThreshold != null && centerY >= zoneBottomThreshold;
    const yDistanceFromTier = tierAnchorY == null ? 0 : Math.abs(centerY - tierAnchorY);
    candidates.push({ box, hasNumericContent: true, lowPriority, yDistanceFromTier });
  }

  candidates.sort(
    (a, b) =>
      Number(b.hasNumericContent) - Number(a.hasNumericContent) ||
      Number(a.lowPriority) - Number(b.lowPriority) ||
      a.yDistanceFromTier - b.yDistanceFromTier
  );
  return candidates.slice(0, 3).map((candidate) => candidate.box);
}

/**
 * SELECTION ONLYの意味的範囲バイアス(Master=0..999 / Legend=≥1000)。
 * 値の捏造には使わない(候補選択のスコア調整専用)。
 * @returns {number} 0 | 0.05
 */
export function mpRangeBonus(value, tier) {
  if (!Number.isFinite(value)) return 0;
  if (tier === 'Master') return value >= 0 && value <= 999 ? 0.05 : 0;
  if (tier === 'Legend') return value >= 1000 ? 0.05 : 0;
  return 0;
}

/**
 * 値がティアのMP表示範囲に整合するか(Master=0..999 / Legend=≥1000)。
 * @returns {boolean}
 */
function valueInTierRange(value, tier) {
  if (!Number.isFinite(value)) return false;
  if (tier === 'Master') return value >= 0 && value <= 999;
  if (tier === 'Legend') return value >= 1000;
  return true;
}

/**
 * 再読み取り候補から最終MP値を選ぶ:
 * score = confidence + 範囲バイアス(tier) - 候補順ペナルティ。
 * tierが範囲バイアスの対象(Master/Legend)なら、範囲整合候補が1つでもある間は
 * 範囲外候補を選ばない(SELECTION ONLY — 候補が減るだけで値は捏造しない)。
 * 数字を持つ候補が無ければ常にnullを返す。
 * @param {Array<{ text:string, confidence:number, value:number|null }>} candidates
 * @param {{ tier?: string|null }} [options]
 * @returns {{ text:string, confidence:number, value:number, source?:string }|null}
 */
export function selectMpPoint(candidates, { tier } = {}) {
  const pool = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => candidate != null && Number.isFinite(candidate.value))
    .map((candidate, index) => ({ ...candidate, order: index }));
  if (!pool.length) return null;
  const inRange = tier ? pool.filter((candidate) => valueInTierRange(candidate.value, tier)) : [];
  const scoped = inRange.length ? inRange : pool;
  let best = null;
  let bestScore = -Infinity;
  for (const candidate of scoped) {
    const score =
      (Number.isFinite(candidate.confidence) ? candidate.confidence : 0) +
      mpRangeBonus(candidate.value, tier) -
      candidate.order * 0.01;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}
