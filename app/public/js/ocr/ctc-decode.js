/**
 * CTC (greedy) デコーダ - PP-OCR rec モデルの出力をテキストへ変換する。
 *
 * PP-OCRのラベルレイアウト:
 *   index 0            = blank (CTC blank)
 *   index 1..N         = 辞書の1文字(ppocrv5_dict.txt の各行、N=18383)
 *   index N+1          = ' ' (空白、use_space_char=true で最後に付加)
 *
 * モデル出力仕様(2026-08実測・一次ソース確認済み):
 *   ch_PP-OCRv5_rec_mobile.onnx は softmax 済みクラス確率を出力する
 *   (PaddleOCR CTCHead が eval mode で softmax を適用し、paddle2onnx が
 *   Softmax op を保持する。RapidOCR / PaddleOCR の CTCLabelDecode も
 *   追加のsoftmaxなしに出力値をそのまま信頼度として使う)。
 *   とはいえ他ソースのONNX差し替えに備え、detectOutputType() で
 *   複数フレームの値域(0..1)とクラス方向の和(≈1)を検証し、
 *   満たさない場合は生ロジットとして softmax してから扱う。
 *
 * confidence セマンティクス(レビュー対応):
 *   - 選択(argmax)は allowedMask(whitelist)内でのみ行う
 *   - confidence は「選択文字の、モデル本来の全クラス分布における確率」
 *     とする。whitelistで O を除外して 0 を選んだ場合、confidence は
 *     0 の元々の確率(例: O=0.90 / 0=0.10 なら 0.10)であり、
 *     マスク後の分布で正規化した値(≈1.0)にはしない
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

export const CTC_BLANK_INDEX = 0;

/** 代替候補を生成する最小マージン(元分布確率差) */
export const ALTERNATIVE_MARGIN = 0.15;

/** 出力タイプ検出の許容誤差(クラス方向の和 ≈ 1) */
export const PROB_SUM_TOLERANCE = 0.05;

/** 出力タイプ検出でサンプリングする最大フレーム数 */
const DETECTION_SAMPLE_FRAMES = 8;

/**
 * 辞書テキスト(1文字1行)からラベル配列を作る。
 * @param {string} dictText
 * @returns {string[]} [blank, ...chars, ' ']
 */
export function buildLabels(dictText) {
  const chars = String(dictText ?? '')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0);
  return [String.fromCharCode(0), ...chars, ' '];
}

/**
 * whitelist文字列から許可インデックスのUint8Arrayを作る。
 * blank(0)は常に許可(フレーム間の区切りに必要)。
 * 辞書に存在しないwhitelist文字は無視する。
 * @param {string[]} labels
 * @param {string|null} whitelist nullなら全文字許可
 */
export function buildAllowedMask(labels, whitelist) {
  const mask = new Uint8Array(labels.length).fill(1);
  if (whitelist === null || whitelist === undefined) return mask;
  mask.fill(0);
  mask[CTC_BLANK_INDEX] = 1;
  const wanted = new Set(Array.from(String(whitelist)));
  for (let i = 1; i < labels.length; i += 1) {
    if (wanted.has(labels[i])) mask[i] = 1;
  }
  return mask;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 出力テンソルが softmax済み確率か生ロジットかを判定する。
 * 複数フレーム(最大8、最初と最後を必ず含む)を検査し、
 * すべてのフレームが「全値が0..1 かつ クラス方向の和≈1」のときのみ確率とみなす。
 * NaN等の非有限値は検査から除外する。
 *
 * @param {Float32Array} logits
 * @param {number} frames
 * @param {number} classes
 * @returns {'probability'|'logits'}
 */
export function detectOutputType(logits, frames, classes) {
  const sampleCount = Math.min(DETECTION_SAMPLE_FRAMES, frames);
  for (let s = 0; s < sampleCount; s += 1) {
    // 最初と最後を必ず含めて等間隔にサンプリング
    const t =
      sampleCount === 1
        ? 0
        : Math.round((s / (sampleCount - 1)) * (frames - 1));
    const base = t * classes;
    let max = -Infinity;
    let min = Infinity;
    let sum = 0;
    for (let c = 0; c < classes; c += 1) {
      const v = logits[base + c];
      if (!isFiniteNumber(v)) continue;
      if (v > max) max = v;
      if (v < min) min = v;
      sum += v;
    }
    if (max === -Infinity) continue; // 全て非有限なフレームは判定 material なし
    if (max > 1.0001) return 'logits';
    if (min < -0.0001) return 'logits'; // 負値を含むなら確率ではない
    if (Math.abs(sum - 1) > PROB_SUM_TOLERANCE) return 'logits';
  }
  return 'probability';
}

/**
 * ロジット (1, T, C) をgreedy CTCデコードする。
 *
 * - 選択: allowedMask内でのargmax(blank=0は常に許可)
 * - confidence: 選択文字の「全クラス分布における確率」
 *   (確率出力ならその値、生ロジットなら全クラスsoftmax後の値)
 * - 非有限値(NaN/Inf)は選択も確率計算も対象外とする
 *
 * @param {Float32Array} logits 長さ T*C
 * @param {number} frames T
 * @param {number} classes C
 * @param {string[]} labels
 * @param {Uint8Array|null} allowedMask
 * @returns {{ text: string, confidence: number, emissions: Array<{t:number,index:number,char:string,prob:number,secondIndex:number,secondProb:number,margin:number}>, alternatives: string[] }}
 */
export function decodeCtc(logits, frames, classes, labels, allowedMask = null) {
  if (logits.length < frames * classes) {
    throw new Error(`CTC入力サイズ不正: logits.length=${logits.length} < frames*classes=${frames * classes}`);
  }
  const mask = allowedMask ?? null;
  const outputType = detectOutputType(logits, frames, classes);
  const isProbability = outputType === 'probability';

  /**
   * フレームtの全クラス分布におけるクラスcの確率を返す。
   * 生ロジットの場合は最大値で引き算したsoftmax(オーバーフロー回避)。
   */
  const probAt = (base, index, frameMax, sumExp) => {
    const value = logits[base + index];
    if (!isFiniteNumber(value)) return 0;
    if (isProbability) return value;
    if (sumExp <= 0) return 0;
    return Math.exp(value - frameMax) / sumExp;
  };

  /** フレーム統計(最大値とsoftmax分母)を遅延計算する */
  const frameStats = (t) => {
    const base = t * classes;
    let frameMax = -Infinity;
    let sumExp = 0;
    for (let c = 0; c < classes; c += 1) {
      const v = logits[base + c];
      if (!isFiniteNumber(v)) continue;
      if (v > frameMax) frameMax = v;
    }
    if (!isProbability && frameMax > -Infinity) {
      for (let c = 0; c < classes; c += 1) {
        const v = logits[base + c];
        if (!isFiniteNumber(v)) continue;
        sumExp += Math.exp(v - frameMax);
      }
    }
    return { base, frameMax, sumExp };
  };

  /** @type {Array<{t:number,index:number,char:string,prob:number,secondIndex:number,secondProb:number,margin:number}>} */
  const emissions = [];
  let prevIndex = -1;

  for (let t = 0; t < frames; t += 1) {
    const base = t * classes;

    // 選択: 許可クラス内でのargmax(2位も記録)
    let bestIndex = -1;
    let bestValue = -Infinity;
    let secondIndex = -1;
    let secondValue = -Infinity;
    for (let c = 0; c < classes; c += 1) {
      if (mask && !mask[c]) continue;
      const v = logits[base + c];
      if (!isFiniteNumber(v)) continue;
      if (v > bestValue) {
        secondValue = bestValue;
        secondIndex = bestIndex;
        bestValue = v;
        bestIndex = c;
      } else if (v > secondValue) {
        secondValue = v;
        secondIndex = c;
      }
    }
    if (bestIndex < 0) continue;

    if (bestIndex !== CTC_BLANK_INDEX && bestIndex !== prevIndex) {
      emissions.push({
        t,
        index: bestIndex,
        char: labels[bestIndex] ?? '',
        prob: 0, // 下段で元分布確率を計算
        secondIndex,
        secondProb: 0,
        margin: 0,
      });
    }
    prevIndex = bestIndex;
  }

  // confidence(元分布確率)とマージンを計算
  for (const emission of emissions) {
    const { base, frameMax, sumExp } = frameStats(emission.t);
    emission.prob = probAt(base, emission.index, frameMax, sumExp);
    emission.secondProb =
      emission.secondIndex >= 0
        ? probAt(base, emission.secondIndex, frameMax, sumExp)
        : 0;
    emission.margin = emission.prob - emission.secondProb;
  }

  const text = emissions.map((e) => e.char).join('');
  const confidence = emissions.length
    ? emissions.reduce((sum, e) => sum + e.prob, 0) / emissions.length
    : 0;

  // 代替候補: マージンが小さい排出フレームの1位を2位(非blank)に置き換えた文字列
  const alternatives = [];
  const sortedByMargin = [...emissions].sort((a, b) => a.margin - b.margin);
  for (const emission of sortedByMargin) {
    if (alternatives.length >= 3) break;
    if (emission.margin > ALTERNATIVE_MARGIN) break;
    if (emission.secondIndex <= 0) continue;
    const alt = emissions
      .map((e) => (e === emission ? labels[emission.secondIndex] : e.char))
      .join('');
    if (alt !== text && !alternatives.includes(alt)) alternatives.push(alt);
  }

  return { text, confidence, emissions, alternatives, outputType };
}
