/**
 * テキスト類似度ユーティリティ。
 * core/validation.js の levenshtein と同じアルゴリズムだが、
 * ブラウザ側でcoreをimportできない(app/public配下のみ静的配信)ため
 * 最小実装をここに持つ。重複管理ではなく配信境界の制約。
 * DOMに依存しない。
 */

export function levenshtein(a, b) {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

/** 0..1 の類似度。空文字同士は1(一致なし扱いにしない) */
export function levenshteinSimilarity(a, b) {
  const textA = String(a ?? '');
  const textB = String(b ?? '');
  if (textA === '' && textB === '') return 1;
  const distance = levenshtein(textA, textB);
  const maxLength = Math.max(textA.length, textB.length);
  if (maxLength === 0) return 1;
  return 1 - distance / maxLength;
}
