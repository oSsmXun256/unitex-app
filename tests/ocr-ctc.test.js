/**
 * ctc-decode のconfidence/softmax判定に関するunit test。
 *
 * レビュー対応(High 1, High 2):
 * - whitelist は選択(argmax)のみに使われ、confidence はモデル本来の
 *   全クラス分布における選択文字の確率であること
 *   (O=0.90 / 0=0.10 で whitelist により 0 を選んでも confidence≈0.10)
 * - 出力タイプ(softmax済み確率 / 生ロジット)の判定は複数フレームを検査し
 *   「全値0..1 かつ クラス方向和≈1」で確率と判定すること
 * - confidence は常に 0..1 に収まること
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAllowedMask,
  decodeCtc,
  detectOutputType,
} from '../app/public/js/ocr/ctc-decode.js';

// idx: 0=blank, 1='0', 2='1', 3='I', 4='l', 5='5', 6='S', 7='O', 8=' '
const L9 = ['\0', '0', '1', 'I', 'l', '5', 'S', 'O', ' '];
const C = L9.length;

function probFrame(entries) {
  // entries: {index: value}、残り0。和が1になるように呼び出し側で調整する
  const frame = new Float32Array(C);
  for (const [index, value] of Object.entries(entries)) {
    frame[Number(index)] = value;
  }
  return frame;
}

function logitFrame(entries, fill = -5) {
  const frame = new Float32Array(C).fill(fill);
  for (const [index, value] of Object.entries(entries)) {
    frame[Number(index)] = value;
  }
  return frame;
}

function framesToLogits(frames) {
  const out = new Float32Array(frames.length * C);
  frames.forEach((frame, t) => out.set(frame, t * C));
  return out;
}

const inRange = (value, low, high) =>
  assert.ok(value >= low && value <= high, `expected ${value} in [${low}, ${high}]`);

// ---- A. whitelist は選択のみ、confidence は元分布 ----

test('A1: 確率出力 O=0.90 / 0=0.08 をwhitelistで0を選ぶとconfidence≈0.08', () => {
  const logits = framesToLogits([probFrame({ 7: 0.9, 1: 0.08, 0: 0.02 })]);
  const mask = buildAllowedMask(L9, '0');
  const decoded = decodeCtc(logits, 1, C, L9, mask);
  assert.equal(decoded.text, '0');
  inRange(decoded.confidence, 0.05, 0.12);
  assert.notEqual(decoded.outputType, 'logits');
});

test('A2: 生ロジット O=4.0 / 0=0.0 をwhitelistで0を選ぶとconfidence≈0.018', () => {
  const logits = framesToLogits([logitFrame({ 7: 4.0, 1: 0.0 })]);
  const mask = buildAllowedMask(L9, '0');
  const decoded = decodeCtc(logits, 1, C, L9, mask);
  assert.equal(decoded.text, '0');
  inRange(decoded.confidence, 0.01, 0.03);
});

test('A3: 確率出力 S=0.85 / 5=0.12 で5を選ぶとconfidence≈0.12', () => {
  const logits = framesToLogits([probFrame({ 6: 0.85, 5: 0.12, 0: 0.03 })]);
  const mask = buildAllowedMask(L9, '0125 ');
  const decoded = decodeCtc(logits, 1, C, L9, mask);
  assert.equal(decoded.text, '5');
  inRange(decoded.confidence, 0.08, 0.16);
});

test('A4: 生ロジット S=3.0 / 5=0.0 で5を選ぶとconfidence≈0.047', () => {
  const logits = framesToLogits([logitFrame({ 6: 3.0, 5: 0.0, 0: -2.0 })]);
  const mask = buildAllowedMask(L9, '5');
  const decoded = decodeCtc(logits, 1, C, L9, mask);
  assert.equal(decoded.text, '5');
  inRange(decoded.confidence, 0.03, 0.07);
});

test('A5: 1/I/l 競合。同じ入力でもwhitelistで選択が変わり、confidenceは選択文字の元確率', () => {
  const logits = framesToLogits([probFrame({ 4: 0.7, 2: 0.25, 3: 0.05 })]);
  const decodedNarrow = decodeCtc(logits, 1, C, L9, buildAllowedMask(L9, '1I'));
  assert.equal(decodedNarrow.text, '1');
  inRange(decodedNarrow.confidence, 0.2, 0.3);

  const decodedWide = decodeCtc(logits, 1, C, L9, buildAllowedMask(L9, '1Il'));
  assert.equal(decodedWide.text, 'l');
  inRange(decodedWide.confidence, 0.65, 0.75);
});

test('A6: whitelistなしで同じ入力をデコードすると禁止文字が当選しconfidenceは元確率', () => {
  const logits = framesToLogits([probFrame({ 7: 0.9, 1: 0.08, 0: 0.02 })]);
  const decoded = decodeCtc(logits, 1, C, L9, null);
  assert.equal(decoded.text, 'O');
  inRange(decoded.confidence, 0.85, 0.95);
});

// ---- B. 出力タイプ判定は複数フレームを見る ----

test('B1: frame0が確率でも後続フレームに>1の値があればロジットとして扱う', () => {
  const f0 = probFrame({ 0: 0.98, 1: 0.0025, 2: 0.0025, 3: 0.0025, 4: 0.0025, 5: 0.0025, 6: 0.0025, 7: 0.0025, 8: 0.0025 });
  const f1 = logitFrame({ 2: 6.0 }, 0);
  const f2 = logitFrame({ 2: 6.0 }, 0);
  const logits = framesToLogits([f0, f1, f2]);
  assert.equal(detectOutputType(logits, 3, C), 'logits');
  const decoded = decodeCtc(logits, 3, C, L9);
  assert.equal(decoded.text, '1');
  inRange(decoded.confidence, 0.95, 1.0);
  assert.ok(decoded.confidence <= 1);
});

test('B2: 全値が0..1でもクラス方向の和が1から離れていればロジットとして扱う', () => {
  const logits = framesToLogits([logitFrame({ 2: 1.0 }, 0.95)]);
  assert.equal(detectOutputType(logits, 1, C), 'logits');
  const decoded = decodeCtc(logits, 1, C, L9);
  inRange(decoded.confidence, 0.08, 0.16);
  assert.ok(decoded.confidence <= 1);
});

test('B3: frame0が負値ならロジットとして扱う(frame0だけのmax判定では漏れるケース)', () => {
  const logits = framesToLogits([logitFrame({}, -2.0), logitFrame({ 5: 3.0 }, -1.0)]);
  assert.equal(detectOutputType(logits, 2, C), 'logits');
  const decoded = decodeCtc(logits, 2, C, L9);
  assert.equal(decoded.text, '5');
  inRange(decoded.confidence, 0.8, 0.92);
  assert.ok(decoded.confidence <= 1);
});

test('B3b: 負値を含み和が1でもロジットとして扱う(下限チェック)', () => {
  // [-0.5, 0.75, 0.75, 0, ...] のように和≈1でも負値があれば確率ではない
  const frame = new Float32Array(C);
  frame[0] = -0.5;
  frame[1] = 0.75;
  frame[2] = 0.75;
  const logits = framesToLogits([frame]);
  assert.equal(detectOutputType(logits, 1, C), 'logits');
  const decoded = decodeCtc(logits, 1, C, L9, buildAllowedMask(L9, '0'));
  assert.equal(decoded.text, '0');
  // softmax(全クラス): exp(-0.5-0.75)... 選択'0'=exp(-0.75)/Z、負値はexp(-1.25)
  assert.ok(decoded.confidence >= 0 && decoded.confidence <= 1);
});

test('B4: 単一フレームのロジット+whitelistでもconfidenceは元分布に基づく', () => {
  const logits = framesToLogits([logitFrame({ 2: 2.0 }, -1.0)]);
  const decoded = decodeCtc(logits, 1, C, L9, buildAllowedMask(L9, '1'));
  assert.equal(decoded.text, '1');
  inRange(decoded.confidence, 0.65, 0.78);
});

// ---- C. confidenceは必ず0..1 ----

test('C1: 全て負のロジットでもconfidenceは正で0..1内(all-negative誤判定の回帰)', () => {
  const logits = framesToLogits([logitFrame({ 0: -6, 2: -5 }, -5.5)]);
  const decoded = decodeCtc(logits, 1, C, L9);
  assert.equal(decoded.text, '1');
  inRange(decoded.confidence, 0.1, 0.25);
});

test('C2: 確率1.0の境界値がロジット誤判定を引き起こさない', () => {
  const logits = framesToLogits([probFrame({ 2: 1.0 })]);
  assert.equal(detectOutputType(logits, 1, C), 'probability');
  const decoded = decodeCtc(logits, 1, C, L9);
  assert.equal(decoded.text, '1');
  assert.equal(decoded.confidence, 1.0);
});

test('C3: 全ケースでconfidenceが0..1に収まる', () => {
  const cases = [
    probFrame({ 7: 0.9, 1: 0.08, 0: 0.02 }),
    logitFrame({ 7: 4.0, 1: 0.0 }),
    logitFrame({ 2: 1e4 }),
    logitFrame({}, -2.0),
  ];
  for (const frame of cases) {
    const decoded = decodeCtc(framesToLogits([frame]), 1, C, L9);
    assert.ok(decoded.confidence >= 0 && decoded.confidence <= 1, `conf out of range: ${decoded.confidence}`);
  }
});

// ---- D. 構造的なエッジ ----

test('D1: 全blank出力は空テキスト・confidence 0', () => {
  const logits = framesToLogits([probFrame({ 0: 1.0 }), probFrame({ 0: 1.0 }), probFrame({ 0: 1.0 }), probFrame({ 0: 1.0 })]);
  const decoded = decodeCtc(logits, 4, C, L9);
  assert.equal(decoded.text, '');
  assert.equal(decoded.confidence, 0);
  assert.deepEqual(decoded.alternatives, []);
});

test('D2: blankのみ許可するマスクでもクラッシュしない', () => {
  const logits = framesToLogits([probFrame({ 7: 0.99, 0: 0.01 })]);
  const blankOnly = new Uint8Array(C);
  blankOnly[0] = 1;
  const decoded = decodeCtc(logits, 1, C, L9, blankOnly);
  assert.equal(decoded.text, '');
  assert.equal(decoded.confidence, 0);
});

test('D2b: 空whitelistはblankのみ許可', () => {
  const mask = buildAllowedMask(L9, '');
  assert.equal(mask[0], 1);
  for (let i = 1; i < C; i += 1) assert.equal(mask[i], 0);
});

test('D3: 禁止文字が当選するフレームを含む連続パターンの折りたたみ', () => {
  const hot = probFrame({ 7: 0.9, 1: 0.08, 0: 0.02 });
  const quiet = probFrame({ 0: 0.97, 7: 0.03 });
  const logits = framesToLogits([hot, hot, quiet, hot]);
  const decoded = decodeCtc(logits, 4, C, L9, buildAllowedMask(L9, '0'));
  assert.equal(decoded.text, '00');
  inRange(decoded.confidence, 0.06, 0.1);
});

test('D4: 単一blankフレーム', () => {
  const decoded = decodeCtc(framesToLogits([probFrame({ 0: 1.0 })]), 1, C, L9);
  assert.equal(decoded.text, '');
  assert.equal(decoded.confidence, 0);
});

// ---- E. 数値ハザード ----

test('E1: 巨大ロジットでもオーバーフローせずconfidence≈1', () => {
  const logits = framesToLogits([logitFrame({ 2: 1e4 }, 0)]);
  const decoded = decodeCtc(logits, 1, C, L9);
  assert.equal(decoded.text, '1');
  assert.ok(Number.isFinite(decoded.confidence));
  inRange(decoded.confidence, 0.99, 1.0);
});

test('E2: NaNを含むフレームでもクラッシュせずconfidenceは有限の0..1', () => {
  const frame = probFrame({ 2: 0.6, 1: 0.4 });
  frame[7] = NaN;
  const logits = framesToLogits([frame]);
  const decoded = decodeCtc(logits, 1, C, L9);
  assert.equal(decoded.text, '1');
  assert.ok(Number.isFinite(decoded.confidence));
  assert.ok(decoded.confidence >= 0 && decoded.confidence <= 1);
});

test('E3: logits長がframes*classes未満ならエラー', () => {
  const short = new Float32Array(C - 1);
  assert.throws(() => decodeCtc(short, 1, C, L9), /サイズ不正/);
});
