/**
 * OCR純粋ロジックの回帰unit test (要件§41 OCR対応)。
 *
 * 対象: app/public/js/ocr/{rank-zone,ensemble,history-rows,numeric,normalizer}.js
 * 所有: tests/ocr-regression.test.js (このファイルのみ)
 * 実行: node --test tests/ocr-regression.test.js
 *
 * ※ Low-confidence retry (LINE_RETRY_CONFIDENCE) はpipelineレベル・ブラウザ専用の
 *   挙動のため、このpure unit testでは対象外(スキップ)。semantics untouched。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseRankZone } from '../app/public/js/ocr/rank-zone.js';
import { selectBestCandidate, semanticBonus } from '../app/public/js/ocr/ensemble.js';
import {
  clusterIntoRows,
  rowQuality,
  deriveRowRoi,
  MIN_ROW_QUALITY,
  REF_HISTORY_ZONE,
  REF_ROW_HEIGHT,
  LEFT_MISSING_PENALTY,
} from '../app/public/js/ocr/history-rows.js';
import { normalizeOcrResult } from '../app/public/js/ocr/normalizer.js';

// ---- helpers ----

/** OCRフィールドモック(既存 ocr-normalizer.test.js のfixture形式に合わせる) */
function field(regionKey, text, confidence) {
  return {
    regionKey, label: '', mode: '', text, confidence, alternatives: [], method: 'line',
    box: { x: 0, y: 0, width: 10, height: 10 }, timings: {}, totalMs: 1,
  };
}

/** entry schema v2 の必須キー(全て常在・未読はnull) */
const ENTRY_V2_KEYS = [
  'name', 'uid', 'rank', 'rank_class', 'rank_points', 'win_rate', 'battles',
  'wins', 'losses', 'mvp_rate', 'mvps', 'knockouts', 'score',
  'streak_current', 'streak_loss', 'streak_best', 'guild', 'favorite_pokemon',
];

const isScalarOrNull = (value) =>
  value === null || (typeof value !== 'object' && typeof value !== 'function');

/** normalizer v2用fixture: rankZoneリージョン + STREAKSテキストを含む */
function v2OcrResult() {
  return {
    anchors: [],
    profile: {
      name: field('profile-name', 'テストプレイヤー1', 0.98),
      guild: field('profile-guild', 'GUILD テストギルド', 0.95),
      uid: field('profile-uid', 'ID: #TEST001', 0.97),
      favoritePokemon: field('profile-favorite-pokemon', 'Reshiram', 0.99),
      rankZone: {
        regionKey: 'profile-rank-zone',
        lines: [
          { text: 'Master', confidence: 0.93 },
          { text: '527 MP', confidence: 0.91 },
        ],
        confidence: 0.92,
        // パイプラインがMP再読み取り済みの確定値
        rankPointsFinal: 527,
      },
    },
    summary: {
      winRate: field('summary-win-rate', '42.0%', 0.99),
      mvpRate: field('summary-mvp-rate', '25.9%', 0.99),
      battles: field('summary-battles', '112', 0.99),
      wins: field('summary-wins', '47', 0.99),
      losses: field('summary-losses', '65', 0.99),
      mvps: field('summary-mvps', '29', 0.98),
      knockouts: field('summary-knockouts', '516', 0.98),
      score: field('summary-score', '6,970', 0.98),
      streaks: field('summary-streaks', 'STREAKS CURRENT 7 LOSS 0 BEST 15', 0.9),
    },
    seasonPokemon: [],
    matchHistory: [],
  };
}

// ---- rank-zone: parseRankZone (§41) ----

test('rank-zone: Ultra単行 "Ultra: Class 5" → tier/class/points', () => {
  const parsed = parseRankZone(['Ultra: Class 5']);
  assert.equal(parsed.rank, 'Ultra');
  assert.equal(parsed.tier, 'Ultra');
  assert.equal(parsed.rankClass, 5);
  assert.equal(parsed.rankPoints, null);
});

test('rank-zone: Master + "527 MP" → points読取・class無し', () => {
  const parsed = parseRankZone(['Master', '527 MP']);
  assert.equal(parsed.rank, 'Master');
  assert.equal(parsed.rankClass, null);
  assert.equal(parsed.rankPoints, 527);
});

test('rank-zone: Legend + "3,004 MP" → カンマ除去の回帰', () => {
  const parsed = parseRankZone(['Legend', '3,004 MP']);
  assert.equal(parsed.tier, 'Legend');
  assert.equal(parsed.rankPoints, 3004);
});

test("rank-zone: Legend画面の '33x Master' をtier誤認しない (§41)", () => {
  const parsed = parseRankZone(['Legend', '33x Master', '3,004 MP']);
  // 中核回帰: カウント行は決してtierにならない
  assert.equal(parsed.tier, 'Legend');
  assert.equal(parsed.rank, 'Legend');
  assert.notEqual(parsed.tier, 'Master');
  assert.equal(parsed.rankPoints, 3004);
  assert.equal(parsed.rankClass, null);
  assert.ok(
    parsed.warnings.some((w) => w.includes('count-line-ignored')),
    `count-line警告が無い: ${JSON.stringify(parsed.warnings)}`
  );
});

test('rank-zone: §41 — Legend+33x Masterゾーンではcount-line-ignored警告 (tierは汚さない)', () => {
  const parsed = parseRankZone(['Legend', '33x Master', '3,004 MP']);
  // 実装の決定: tier行が実在する場合、カウント行は無視され count-line-ignored を出す
  // (rank-line-ambiguous は「カウント行のみがtier語を含む場合」専用 — 次テスト参照)
  assert.ok(
    parsed.warnings.includes('count-line-ignored:33x Master'),
    `count-line-ignored:33x Master 警告を期待するが実際: ${JSON.stringify(parsed.warnings)}`
  );
  // 中核保証: '33x Master' がtier化しないハードギャランティは維持される
  assert.equal(parsed.tier, 'Legend');
  assert.equal(parsed.rankPoints, 3004);
  assert.equal(parsed.rankClass, null);
});

test('rank-zone: カウント行のみがtier語を含む場合 → tier=null + rank-line-ambiguous', () => {
  // 実装ドキュメント通りのトリガー条件(rank-zone.js:117)
  const parsed = parseRankZone(['33x Master']);
  assert.equal(parsed.tier, null);
  assert.equal(parsed.rank, null);
  assert.ok(parsed.warnings.some((w) => w.includes('rank-line-ambiguous')));
});

test('rank-zone: Master単行 → points=null + mp-not-read (捏造なし)', () => {
  const parsed = parseRankZone(['Master']);
  assert.equal(parsed.tier, 'Master');
  assert.equal(parsed.rankPoints, null);
  assert.ok(parsed.warnings.includes('mp-not-read'));
});

test('rank-zone: 全角表記 (NFKC正規化) でも同一結果・クラッシュしない', () => {
  // 実装仕様: cleanZoneLineがNFKC正規化するため半角と同等に扱われる
  const parsed = parseRankZone(['Ｍａｓｔｅｒ', '５２７ ＭＰ']);
  assert.equal(parsed.tier, 'Master');
  assert.equal(parsed.rankClass, null);
  assert.equal(parsed.rankPoints, 527);
  assert.deepEqual(
    parsed.warnings.filter((w) => w !== ''),
    []
  );
});

test('rank-zone: 裸数字subline "527" (MPトークン無し) はポイントにならない', () => {
  const parsed = parseRankZone(['Master', '527']);
  assert.equal(parsed.tier, 'Master');
  assert.equal(parsed.rankPoints, null);
  assert.ok(parsed.warnings.includes('mp-not-read'));
});

// ---- ensemble: selectBestCandidate ----

test('ensemble: confidence+semanticBonus合計で最良候補を選ぶ', () => {
  const candidates = [
    { text: 'O1Z!', confidence: 0.85, source: 'standard' }, // numeric不正 → bonus 0
    { text: '112', confidence: 0.8, source: 'wide' },       // 0.8 + 0.08 = 0.88 で逆転
  ];
  const best = selectBestCandidate(candidates, { mode: 'numeric' });
  assert.equal(best.text, '112');
  assert.equal(best.bonus, semanticBonus('112', 'numeric'));
  assert.ok(Math.abs(best.score - (0.8 + semanticBonus('112', 'numeric'))) < 1e-9);
});

test('ensemble: numeric妥当性ボーナスが同じconfidenceの不正テキストに勝つ', () => {
  const candidates = [
    { text: 'abc', confidence: 0.9, source: 'standard' },
    { text: '112', confidence: 0.9, source: 'tight' },
  ];
  const best = selectBestCandidate(candidates, { mode: 'numeric' });
  assert.equal(best.text, '112');
  assert.ok(best.score > 0.9);
});

test('ensemble: 同点tie-breakはsource優先度 det > standard (どちら順でも安定)', () => {
  const make = (first, second) => [
    { text: '12345', confidence: 0.9, source: first },
    { text: '12345', confidence: 0.9, source: second },
  ];
  assert.equal(selectBestCandidate(make('standard', 'det'), { mode: 'text' }).source, 'det');
  assert.equal(selectBestCandidate(make('det', 'standard'), { mode: 'text' }).source, 'det');
});

test('ensemble: 候補の追加フィールドはパススルー・空/不正候補はnull', () => {
  const single = selectBestCandidate(
    [{ text: 'abcde', confidence: 0.5, source: 'det', box: { x: 1, y: 2, width: 3, height: 4 } }],
    { mode: 'text' }
  );
  assert.equal(single.source, 'det');
  assert.deepEqual(single.box, { x: 1, y: 2, width: 3, height: 4 });
  assert.ok(Math.abs(single.score - (0.5 + semanticBonus('abcde', 'text'))) < 1e-9);

  assert.equal(selectBestCandidate([], { mode: 'numeric' }), null);
  assert.equal(selectBestCandidate([{ confidence: 0.9 }], { mode: 'numeric' }), null); // text無しは棄却
  assert.equal(selectBestCandidate(null), null);
});

// ---- history-rows: clusterIntoRows / rowQuality / deriveRowRoi ----

/** 2つの明確なバンド + 小さすぎるノイズボックス */
function syntheticBoxes() {
  return [
    // バンドA (y-center ≈ 112)
    { x: 810, y: 100, width: 120, height: 24, score: 0.95 },
    { x: 1010, y: 102, width: 90, height: 20, score: 0.9 },
    { x: 1260, y: 101, width: 110, height: 22, score: 0.92 },
    // ノイズ (extent 12px < minRowWidthPx 40 → 棄却される)
    { x: 600, y: 170, width: 12, height: 8, score: 0.5 },
    // バンドB (y-center ≈ 252)
    { x: 810, y: 240, width: 130, height: 24, score: 0.93 },
    { x: 1030, y: 242, width: 80, height: 20, score: 0.91 },
  ];
}

test('history-rows: 2バンド+ノイズ → 2行 (y昇順・ノイズ棄却)', () => {
  const rows = clusterIntoRows(syntheticBoxes());
  assert.equal(rows.length, 2);
  assert.ok(rows[0].top < rows[1].top, 'top昇順でソートされる');
  assert.deepEqual(rows[0].boxes.map((b) => b.x), [810, 1010, 1260]); // xソート
  for (const row of rows) {
    for (const b of row.boxes) {
      assert.notEqual(b.x, 600, 'ノイズボックスは行に含まれない');
    }
  }
});

test('history-rows: minGapPx尊重 — 大きくすればバンドが1行にマージされる', () => {
  const merged = clusterIntoRows(syntheticBoxes(), { minGapPx: 200 });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].boxes.length, 6);
  const separated = clusterIntoRows(syntheticBoxes(), { minGapPx: 14 });
  assert.equal(separated.length, 2);
});

test('history-rows: rowQualityがMIN_ROW_QUALITY (0.35) 境界で低品質行を分離する', () => {
  const zoneRef = { x: REF_HISTORY_ZONE.x, width: REF_HISTORY_ZONE.width };
  const makeRow = (meanScore) => ({
    top: 0,
    bottom: 20,
    score: meanScore,
    extent: 490,
    boxes: [
      { x: 810, y: 0, width: 150, height: 20, score: meanScore },  // 左端カラム風
      { x: 1050, y: 2, width: 250, height: 18, score: meanScore }, // 十分な総幅
    ],
  });
  const lowRow = makeRow(0.34);
  const highRow = makeRow(0.36);
  assert.ok(rowQuality(lowRow, zoneRef) < MIN_ROW_QUALITY);
  assert.ok(rowQuality(highRow, zoneRef) >= MIN_ROW_QUALITY);
  // 境界フィルタのセマンティクス: 低品質行だけが落ちる
  const kept = [lowRow, highRow].filter((r) => rowQuality(r, zoneRef) >= MIN_ROW_QUALITY);
  assert.deepEqual(kept, [highRow]);
});

test('history-rows: 左端カラム風ボックス欠落はLEFT_MISSING_PENALTY倍', () => {
  const zoneRef = { x: 800, width: REF_HISTORY_ZONE.width };
  const baseBoxes = (offset) => [
    { x: 810 + offset, y: 0, width: 400, height: 20, score: 0.5 },
    { x: 1250 + offset, y: 0, width: 200, height: 20, score: 0.5 },
  ];
  const withLeft = { top: 0, bottom: 20, boxes: baseBoxes(0) };   // 先頭30%以内にboxあり
  const noLeft = { top: 0, bottom: 20, boxes: baseBoxes(300) };   // 全部右側
  const qWith = rowQuality(withLeft, zoneRef);
  const qWithout = rowQuality(noLeft, zoneRef);
  assert.ok(Math.abs(qWithout - qWith * LEFT_MISSING_PENALTY) < 1e-9);
});

test('history-rows: deriveRowRoi — 参照行高(scale=1)で期待オフセット・ゾーン内収まり', () => {
  const zone = REF_HISTORY_ZONE;
  const top = 900;
  const roi = deriveRowRoi({ top, bottom: top + REF_ROW_HEIGHT }, zone);

  // 主要セルの相対オフセット(scale=1なので参照dy/hそのもの)
  assert.deepEqual(roi.time.box, { x: 818, y: top + 12, width: 112, height: 34 });
  assert.deepEqual(roi.topValue.box, { x: 1078, y: top + 27, width: 50, height: 22 });
  assert.deepEqual(roi.healingPct.box, { x: 1402, y: top + 47, width: 46, height: 12 });
  assert.deepEqual(roi.level.altBox, { x: 982, y: top + 60, width: 20, height: 17 });

  // 全14セル(time..healingPct)が揃い、全ボックスがゾーン内に収まる
  const expectedKeys = [
    'time', 'map', 'mode', 'badge', 'level', 'topValue', 'bottomValue', 'kda',
    'damage', 'damageTaken', 'healing', 'damagePct', 'damageTakenPct', 'healingPct',
  ];
  for (const key of expectedKeys) {
    assert.ok(roi[key], `missing cell: ${key}`);
  }
  for (const cell of Object.values(roi)) {
    const boxes = [cell.box, ...(cell.altBox ? [cell.altBox] : [])];
    for (const box of boxes) {
      assert.ok(box.x >= zone.x, `x左逸脱: ${JSON.stringify(box)}`);
      assert.ok(box.x + box.width <= zone.x + zone.width, `x右逸脱: ${JSON.stringify(box)}`);
      assert.ok(box.y >= zone.y, `y上逸脱: ${JSON.stringify(box)}`);
      assert.ok(box.y + box.height <= zone.y + zone.height, `y下逸脱: ${JSON.stringify(box)}`);
    }
  }
});

test('history-rows: deriveRowRoi — 行高2倍ならscale=2で縦オフセット・高さが伸びる', () => {
  const zone = REF_HISTORY_ZONE;
  const top = 862;
  const roi = deriveRowRoi({ top, bottom: top + REF_ROW_HEIGHT * 2 }, zone);
  assert.equal(roi.time.box.y, top + 12 * 2);
  assert.equal(roi.time.box.height, 34 * 2);
  assert.equal(roi.topValue.box.y, top + 27 * 2);
});

// ---- normalizer v2 ----

test('normalizer v2: entryがv2全キーを常在させ、各値はscalar/null', () => {
  const { entry } = normalizeOcrResult(v2OcrResult());
  for (const key of ENTRY_V2_KEYS) {
    assert.ok(Object.hasOwn(entry, key), `entry v2キー欠落: ${key}`);
    assert.ok(
      isScalarOrNull(entry[key]),
      `entry.${key} が非scalar: ${JSON.stringify(entry[key])}`
    );
  }
  assert.equal(Object.keys(entry).length, ENTRY_V2_KEYS.length);

  // 代表値の検証(rankZone経由)
  assert.equal(entry.name, 'テストプレイヤー1');
  assert.equal(entry.uid, '#TEST001');
  assert.equal(entry.rank, 'Master');
  assert.equal(entry.rank_class, null);
  assert.equal(entry.rank_points, 527);
  assert.equal(entry.win_rate, 42);
  assert.equal(entry.battles, 112);
  assert.equal(entry.wins, 47);
  assert.equal(entry.losses, 65);
  assert.equal(entry.mvps, 29);
  assert.equal(entry.knockouts, 516);
  assert.equal(entry.score, 6970);
  assert.equal(entry.streak_current, 7);
  assert.equal(entry.streak_loss, 0);
  assert.equal(entry.streak_best, 15);
  assert.equal(entry.guild, 'テストギルド');
  assert.equal(entry.favorite_pokemon, 'Reshiram');
});

test('normalizer v2: 回帰 — fields値にplain objectが混入しない ([object Object]事故)', () => {
  const { fields } = normalizeOcrResult(v2OcrResult());
  assert.ok(Object.keys(fields).length > 0);
  for (const [key, fieldEntry] of Object.entries(fields)) {
    assert.ok(
      isScalarOrNull(fieldEntry.value),
      `fields[${key}].value が非scalar: ${JSON.stringify(fieldEntry.value)}`
    );
  }
});

test('normalizer v2: streaksは3スカラーに分解され、fields.streaksは存在しない', () => {
  const { fields, summary } = normalizeOcrResult(v2OcrResult());
  assert.ok(Object.hasOwn(fields, 'streakCurrent'));
  assert.ok(Object.hasOwn(fields, 'streakLoss'));
  assert.ok(Object.hasOwn(fields, 'streakBest'));
  assert.equal(fields.streakCurrent.value, 7);
  assert.equal(fields.streakLoss.value, 0);
  assert.equal(fields.streakBest.value, 15);
  assert.equal(fields.streaks, undefined, "fields.streaks (object値) は追跡しない");
  assert.equal(summary.streakCurrent, 7);
  assert.equal(summary.streakLoss, 0);
  assert.equal(summary.streakBest, 15);
});

test('normalizer v2: 整合ランクゾーンはrank-consistency ok:true', () => {
  const { crossValidation } = normalizeOcrResult(v2OcrResult()); // Master + 527 MP
  const rankCheck = crossValidation.find((c) => c.id === 'rank-consistency');
  assert.ok(rankCheck, 'rank-consistencyチェックが存在する');
  assert.equal(rankCheck.ok, true);
  assert.deepEqual(crossValidation.filter((c) => !c.ok), []);
});

test('normalizer v2: 不可能な組合せ (Ultra + ポイント) はrank-consistency ok:false', () => {
  // クラス表記のあるティア(Ultra以下)にポイントが付く矛盾を直接入力として与える
  const contradictory = {
    anchors: [],
    profile: {
      rankZone: {
        lines: [
          { text: 'Ultra: Class 5', confidence: 0.95 },
          { text: '900 MP', confidence: 0.9 },
        ],
        confidence: 0.92,
      },
    },
  };
  const { entry, crossValidation } = normalizeOcrResult(contradictory);
  assert.equal(entry.rank, 'Ultra');
  assert.equal(entry.rank_class, 5);
  assert.equal(entry.rank_points, 900);
  const rankCheck = crossValidation.find((c) => c.id === 'rank-consistency');
  assert.ok(rankCheck, 'rank-consistencyチェックが存在する');
  assert.equal(rankCheck.ok, false);
  assert.ok(rankCheck.detail.length > 0);
});

test('normalizer v2: matchHistoryは行数可変 — 3行入力→3行出力+rowConfidence保持', () => {
  const ocr = v2OcrResult();
  ocr.matchHistory = [1, 2, 3].map((slot) => ({
    slot,
    rowConfidence: 0.88 + slot * 0.01,
    time: field(`history-${slot}-time`, `about ${slot} hours ago`, 0.9),
    topValue: field(`history-${slot}-topValue`, '478', 0.97),
    kda: field(`history-${slot}-kda`, '5 / 5 / 0', 0.95),
  }));
  const { matchHistory } = normalizeOcrResult(ocr);
  assert.equal(matchHistory.length, 3);
  matchHistory.forEach((row, i) => {
    assert.equal(row.index, i + 1);
    assert.equal(typeof row.rowConfidence, 'number', `row ${i}: rowConfidenceが数値`);
    assert.equal(row.ko, 5);
    assert.equal(row.topValue, 478);
  });

  // 0行入力も可変長として妥当
  const empty = normalizeOcrResult(v2OcrResult());
  assert.equal(empty.matchHistory.length, 0);
});
