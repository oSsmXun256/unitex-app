/**
 * OCR v2.3 regression test (feature/ocr-rating-team-v2)。
 *
 * 検証対象:
 *  - ensemble.pickDetCandidate: production形状(scoreなし)のconfidence選択とNaNガード、tie-break
 *  - normalizer.normalizeOcrResult: サマリー数値のRAWパススルー(クランプ/丸め禁止)+クロスバリデーション連動
 *  - rank-zone.parseRankZone: combined行("33x Master 3,004 MP")のtier非化/MP供給とhasMpTokenText
 *  - normalizer.isEffectivelyEmptySeasonRow + シーズン行のスパース維持(リナンバリング禁止)
 *  - normalizer.filterSnapshotMatchHistory: UI永続化ゲート
 *  - core/validation.js: UID_PATTERN と UID 正規化/検証
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pickDetCandidate } from '../app/public/js/ocr/ensemble.js';
import {
  normalizeOcrResult,
  isEffectivelyEmptySeasonRow,
  filterSnapshotMatchHistory,
} from '../app/public/js/ocr/normalizer.js';
import { parseRankZone, hasMpTokenText } from '../app/public/js/ocr/rank-zone.js';
import { validateEntry, UID_PATTERN } from '../core/validation.js';

// ---- 1. pickDetCandidate (det候補セレクタ) ----

test('det候補: production形状(scoreなし)では高confidence候補が勝つ', () => {
  const second = { text: '13', confidence: 0.8 };
  const winner = pickDetCandidate([
    { text: '1', confidence: 0.55 },
    second,
  ]);
  // decodeCtcの候補にはdet scoreがないためconfidence単独で比較する。
  assert.equal(winner.text, '13');
  assert.equal(winner, second); // 入力オブジェクトそのものを返す
});

test('det候補: undefined/NaNのconfidenceは0として扱う', () => {
  const undefConfidence = pickDetCandidate([
    { text: '7', confidence: undefined },
    { text: '88', confidence: 0.5 },
  ]);
  assert.equal(undefConfidence.text, '88');

  const nanConfidence = pickDetCandidate([
    { text: 'a', confidence: Number.NaN },
    { text: 'bb', confidence: 0.4 },
  ]);
  assert.equal(nanConfidence.text, 'bb');

  // 両候補とも非finiteでもtie-breakが機能する
  const bothInvalid = pickDetCandidate([
    { text: 'x', confidence: Number.NaN },
    { text: 'yy', confidence: undefined },
  ]);
  assert.equal(bothInvalid.text, 'yy');
});

test('det候補: 同点tie-breakは長いテキスト→より前のindex', () => {
  const longerWins = pickDetCandidate([
    { text: '12', confidence: 0.5 },
    { text: '123', confidence: 0.5 },
  ]);
  assert.equal(longerWins.text, '123');

  const firstStays = pickDetCandidate([
    { text: 'ab', confidence: 0.5 },
    { text: 'cd', confidence: 0.5 },
  ]);
  assert.equal(firstStays.text, 'ab');
});

test('det候補: 空/不正入力はnull、単一候補はそのまま返す', () => {
  assert.equal(pickDetCandidate([]), null);
  assert.equal(pickDetCandidate(null), null);
  assert.equal(pickDetCandidate(undefined), null);
  const only = { text: '9', confidence: 0.1 };
  assert.equal(pickDetCandidate([only]), only);
});

// ---- 2. CLAMP BYPASS (RAW数値パススルー) ----

test('正規化: mvp_rate 427% は100にクランプされずRAW値+関連チェック失敗', () => {
  const normalized = normalizeOcrResult({
    profile: {},
    summary: {
      winRate: { text: '55%', confidence: 0.9 },
      mvpRate: { text: '427%', confidence: 0.8 },
      battles: { text: '25.3', confidence: 0.9 },
    },
    seasonPokemon: [],
    matchHistory: [],
  });

  assert.equal(normalized.summary.mvpRate, 427);
  assert.equal(normalized.entry.mvp_rate, 427);
  assert.notEqual(normalized.entry.mvp_rate, 100);

  const mvpCheck = normalized.crossValidation.find((check) => check.id === 'mvpRate range');
  assert.ok(mvpCheck, 'mvpRate range チェックが出力される');
  assert.equal(mvpCheck.ok, false);

  // 失敗チェックに応じてmvpRateフィールドのconfidenceが減点される(-0.2)
  assert.equal(normalized.fields.mvpRate.value, 427);
  assert.equal(normalized.fields.mvpRate.raw, '427%');
  assert.ok(Math.abs(normalized.fields.mvpRate.confidence - 0.6) < 1e-9);

  // battles は丸められない
  assert.equal(normalized.entry.battles, 25.3);
  assert.equal(Number.isInteger(normalized.entry.battles), false);
});

test('正規化: 負のwin_rate "-12.5" もRAWのまま通過する', () => {
  const normalized = normalizeOcrResult({
    profile: {},
    summary: { winRate: { text: '-12.5', confidence: 0.8 } },
    seasonPokemon: [],
    matchHistory: [],
  });
  assert.equal(normalized.summary.winRate, -12.5);
  assert.equal(normalized.entry.win_rate, -12.5);
  assert.equal(normalized.fields.winRate.value, -12.5);
});

// ---- 3. COMBINED LINE (ランクゾーン) ----

test('ランクゾーン: combined行のみではtier不確定(rank-line-ambiguous)だがMPは読める', () => {
  const zone = parseRankZone(['33x Master 3,004 MP']);
  assert.equal(zone.tier, null);
  assert.equal(zone.rank, null);
  assert.equal(zone.rankPoints, 3004);
  assert.ok(zone.warnings.includes('rank-line-ambiguous'));
  const countWarning = zone.warnings.find((warning) => warning.startsWith('count-line-ignored:'));
  assert.ok(countWarning, 'count-line-ignored警告が出る');
  assert.ok(countWarning.includes('33x Master 3,004 MP'));
  assert.equal(zone.confidenceHint, 'low');
});

test('ランクゾーン: Legend行+combined行はtier=Legend・points=3004・警告はcount行のみ', () => {
  const zone = parseRankZone(['Legend', '33x Master 3,004 MP']);
  assert.equal(zone.tier, 'Legend');
  assert.equal(zone.rankPoints, 3004);
  assert.equal(zone.rankClass, null);
  assert.equal(zone.warnings.length, 1);
  assert.ok(zone.warnings[0].startsWith('count-line-ignored:'));
  assert.ok(!zone.warnings.includes('rank-line-ambiguous'));
  assert.equal(zone.confidenceHint, 'medium');
});

test('hasMpTokenText 真理値表(MPトークン必須・裸カウントは常にfalse)', () => {
  const positives = ['527 MP', '3,004 MP', '527mp', '５２７ ＭＰ', '33x Master 3,004 MP'];
  for (const text of positives) {
    assert.equal(hasMpTokenText(text), true, `"${text}" はMPトークン持ち`);
  }
  const negatives = ['33x Master', '33x Master 2', 'MP527', 'Master', '', null];
  for (const text of negatives) {
    assert.equal(hasMpTokenText(text), false, `"${text}" はMPトークン無し`);
  }
});

// ---- 4. EMPTY SEASON ROWS (実質空行の除外) ----

test('シーズン行: 実質空行は除外され、残スロットは欠番維持でリナンバリングしない', () => {
  const normalized = normalizeOcrResult({
    profile: {},
    summary: {},
    seasonPokemon: [
      {
        slot: 1,
        name: { text: 'Pikachu', confidence: 0.9 },
        games: { text: '40', confidence: 0.9 },
        winRate: { text: '62%', confidence: 0.9 },
      },
      { slot: 2, name: { text: '', confidence: 0.05 }, games: null, winRate: null },
      { slot: 3, games: { text: '21', confidence: 0.8 } },
      { slot: 4, winRate: { text: '48.5%', confidence: 0.8 } },
    ],
    matchHistory: [],
  });

  assert.deepEqual(normalized.seasonPokemon.map((row) => row.slot), [1, 3, 4]);
  assert.equal(normalized.seasonPokemon.length, 3);
  assert.equal(normalized.seasonPokemon[0].games, 40);
  assert.equal(normalized.seasonPokemon[0].winRate, 62);
  assert.equal(normalized.seasonPokemon[1].games, 21);
  assert.equal(normalized.seasonPokemon[2].winRate, 48.5);
});

test('isEffectivelyEmptySeasonRow 真理値表', () => {
  assert.equal(isEffectivelyEmptySeasonRow(null), true);
  assert.equal(isEffectivelyEmptySeasonRow({}), true);
  assert.equal(isEffectivelyEmptySeasonRow({ name: '', games: null, winRate: null }), true);
  assert.equal(isEffectivelyEmptySeasonRow({ name: 'Pikachu', games: null, winRate: null }), false);
  // 0は「読めていない」ではなく実データ
  assert.equal(isEffectivelyEmptySeasonRow({ name: '', games: 0, winRate: null }), false);
  assert.equal(isEffectivelyEmptySeasonRow({ name: '', games: null, winRate: 0 }), false);
});

// ---- 5. PERSISTENCE GATE (filterSnapshotMatchHistory) ----

test('永続化ゲート: デフォルト閾値0.5で低信頼行・rowConfidence欠落行を除外する', () => {
  const high = { index: 0, rowConfidence: 0.7 };
  const low = { index: 1, rowConfidence: 0.4 };
  const missing = { index: 2 };
  const kept = filterSnapshotMatchHistory([high, low, missing]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0], high);
});

test('永続化ゲート: カスタム閾値・以上境界・NaNを尊重する', () => {
  const rows = [
    { index: 0, rowConfidence: 0.7 },
    { index: 1, rowConfidence: 0.4 },
    { index: 2, rowConfidence: Number.NaN },
  ];
  assert.deepEqual(
    filterSnapshotMatchHistory(rows, { minRowConfidence: 0.35 }).map((row) => row.index),
    [0, 1]
  );
  assert.deepEqual(
    filterSnapshotMatchHistory(rows, { minRowConfidence: 0.7 }).map((row) => row.index),
    [0]
  );
  assert.deepEqual(filterSnapshotMatchHistory(rows, { minRowConfidence: 0.8 }), []);
});

test('永続化ゲート: null/undefined入力は空配列', () => {
  assert.deepEqual(filterSnapshotMatchHistory(null), []);
  assert.deepEqual(filterSnapshotMatchHistory(undefined), []);
});

// ---- 6. MALFORMED UID (validation) ----

test('UID_PATTERN: #＋英数字5〜12桁のみ(大文字限定)', () => {
  assert.ok(UID_PATTERN.test('#TEST002'));
  assert.ok(UID_PATTERN.test('#ABCDE'));
  assert.ok(UID_PATTERN.test('#ABCDEFGHIJKL'));
  assert.ok(!UID_PATTERN.test('#ABCD'));
  assert.ok(!UID_PATTERN.test('#ABCDEFGHIJKLM'));
  assert.ok(!UID_PATTERN.test('TEST002'));
  assert.ok(!UID_PATTERN.test('#test002'));
});

test('UID検証: "UID-XYZ" は形式違反でok:false + field uid エラー(/#＋英数字/)', () => {
  const result = validateEntry({ name: 'X', uid: 'UID-XYZ' });
  assert.equal(result.ok, false);
  const uidError = result.errors.find((error) => error.field === 'uid');
  assert.ok(uidError, 'uidエラーが出る');
  assert.match(uidError.message, /#＋英数字/);
  assert.equal(result.data.uid, null);
});

test('UID検証: 前後空白・小文字はcanonical化、##は1個に畳んだ上で桁数判定', () => {
  const canonical = validateEntry({ name: 'X', uid: ' test002 ' });
  assert.equal(canonical.data.uid, '#TEST002');
  assert.equal(canonical.errors.some((error) => error.field === 'uid'), false);
  assert.equal(canonical.ok, true);

  // '##ab12' → '#AB12' (4桁) へ畳まれた上で拒否(実装仕様どおり)
  const doubleHash = validateEntry({ name: 'X', uid: '##ab12' });
  assert.equal(doubleHash.ok, false);
  assert.ok(doubleHash.errors.some((error) => error.field === 'uid'));
  assert.equal(doubleHash.data.uid, null);
});

test('UID検証: 未入力はエラー無しでdata.uid=null', () => {
  const absent = validateEntry({ name: 'Y' });
  assert.equal(absent.data.uid, null);
  assert.equal(absent.errors.some((error) => error.field === 'uid'), false);
  assert.equal(absent.ok, true);
});
