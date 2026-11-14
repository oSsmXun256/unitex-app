/**
 * OCR数値テキストのパースと正規化。
 * core/validation.js の parseNumeric と重複管理しないため、
 * ここでは「OCR特有の表記ゆれを既存schemaの値へ落とす」ことだけを責務とし、
 * 範囲チェック等の本質的なvalidationはサーバー側 core/validation.js が行う。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

/**
 * 数値テキストをパースする。
 * @param {string} raw OCRで読んだ文字列
 * @param {Object} [options]
 * @param {boolean} [options.allowKSuffix] "44k" "6,970" "7.1k" 等のk/Mサフィックス
 * @returns {{ value: number|null, text: string, hadSuffix: boolean }}
 */
export function parseNumericText(raw, { allowKSuffix = false } = {}) {
  const original = String(raw ?? '').trim();
  let text = original.normalize('NFKC').replace(/[\s\u00a0]/g, '');
  let hadSuffix = false;

  if (allowKSuffix) {
    const suffixMatch = /^([\d.,]+)([kKmM])$/.exec(text);
    if (suffixMatch) {
      hadSuffix = true;
      text = suffixMatch[1];
      // サフィックスは値の文字列表現として保持する(44k は 44000 にしない。
      // UniteAPI表示の "44k" は概数のため)
      return { value: null, text: `${suffixMatch[1]}${suffixMatch[2].toLowerCase()}`, hadSuffix: true, suffix: suffixMatch[2].toLowerCase() };
    }
  }

  const hadPercent = text.endsWith('%');
  if (hadPercent) text = text.slice(0, -1);
  text = text.replace(/[,，]/g, '');
  if (text === '' || text === '.' || text === '-') return { value: null, text: original, hadSuffix: false };
  const value = Number(text);
  if (!Number.isFinite(value)) return { value: null, text: original, hadSuffix: false };
  return { value, text, hadPercent, hadSuffix: false };
}

/**
 * "5 / 5 / 0" 形式のKDAを分解する。
 * @returns {{ ko: number|null, assist: number|null, interrupt: number|null }}
 */
export function parseKda(raw) {
  const text = String(raw ?? '').replace(/\s/g, '');
  const match = /^(\d+)\/(\d+)\/(\d+)$/.exec(text);
  if (!match) return { ko: null, assist: null, interrupt: null };
  return {
    ko: Number(match[1]),
    assist: Number(match[2]),
    interrupt: Number(match[3]),
  };
}

/**
 * tier別名テーブル(canonical名 → 表記ゆれ一覧)。core/validation.js の
 * RANK_ALIASES と同じcanonical名。rank-zone.js からも再利用される。
 */
export const TIER_ALIASES = Object.freeze([
  ['Beginner', Object.freeze(['beginner', 'ビギナー'])],
  ['Great', Object.freeze(['great', 'グレート'])],
  ['Expert', Object.freeze(['expert', 'エキスパート'])],
  ['Veteran', Object.freeze(['veteran', 'ベテラン'])],
  ['Ultra', Object.freeze(['ultra', 'ウルトラ'])],
  ['Master', Object.freeze(['master', 'マスター'])],
  ['Legend', Object.freeze(['legend', 'レジェンド'])],
]);

/**
 * Rank表示テキスト ("Ultra: Class 5") をtier/classへ分解する。
 * core/validation.js の RANK_ALIASES と同じtier名へ正規化する。
 * @returns {{ tier: string|null, class: number|null, text: string }}
 */
export function parseRankText(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return { tier: null, class: null, text };
  const lower = text.toLowerCase();
  let tier = null;
  for (const [canonical, aliases] of TIER_ALIASES) {
    if (aliases.some((alias) => lower.includes(alias))) {
      tier = canonical;
      break;
    }
  }
  const classMatch = /class\s*(\d+)/i.exec(text);
  const classNumber = classMatch ? Number(classMatch[1]) : null;
  return { tier, class: classNumber, text };
}

/**
 * UID表示 ("ID: #TEST001") からUID部分を取り出す。
 */
export function parseUid(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const match = /#?([A-Z0-9]{5,12})/i.exec(text.replace(/^id\s*:?/i, '').trim());
  return match ? `#${match[1].toUpperCase()}` : null;
}
