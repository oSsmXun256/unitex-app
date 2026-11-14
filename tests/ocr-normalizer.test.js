/**
 * ブラウザOCR純粋ロジックモジュールのunit test。
 * DOMに依存しないモジュール(regions/ctc-decode/numeric/confidence/
 * screen-detector/normalizer/det-postprocess/pokemon-list)を検証する。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { REGIONS, REGION_GROUPS, toPixelBox, padPixelBox, clampPixelBox, REFERENCE_SIZE } from '../app/public/js/ocr/regions.js';
import { buildLabels, buildAllowedMask, decodeCtc, CTC_BLANK_INDEX } from '../app/public/js/ocr/ctc-decode.js';
import { parseNumericText, parseKda, parseRankText, parseUid } from '../app/public/js/ocr/numeric.js';
import { crossValidateSummary, applyAdjustments, levelFor, CONFIDENCE_LEVELS } from '../app/public/js/ocr/confidence.js';
import { scoreScreenAnchors, isSupportedScreen } from '../app/public/js/ocr/screen-detector.js';
import { normalizeOcrResult } from '../app/public/js/ocr/normalizer.js';
import { extractBoxes } from '../app/public/js/ocr/det-postprocess.js';
import { matchPokemonName, POKEMON_NAMES } from '../app/public/js/ocr/pokemon-list.js';
import {
  layoutFromSummaryBox,
  toProfilePixelBox,
  profilePixelBoxToRel,
} from '../app/public/js/ocr/profile-layout.js';

// ---- regions ----

test('regions: 相対ボックスが基準解像度で期待ピクセルになる', () => {
  const box = toPixelBox(REGIONS['summary-battles'].box, REFERENCE_SIZE.width, REFERENCE_SIZE.height);
  assert.equal(box.x, 733);
  assert.equal(box.y, 740);
  assert.equal(box.width, 34);
  assert.equal(box.height, 20);
});

test('regions: 別解像度でも線形スケールされる', () => {
  const box = toPixelBox(REGIONS['summary-battles'].box, 3810, 3952);
  assert.equal(box.x, 1466);
  assert.equal(box.y, 1480);
});

test('regions: 実コンテンツ基準で高DPIフルページのROIを補正する', () => {
  const layout = layoutFromSummaryBox({ x: 459, y: 1094, width: 1620 });
  const box = toProfilePixelBox(REGIONS['summary-battles'].box, 2538, 2955, layout);
  assert.deepEqual(box, { x: 939, y: 1108, width: 51, height: 30 });
});

test('regions: フッター量だけ違う画像では基準ROIを動かさない', () => {
  const layout = layoutFromSummaryBox({ x: 413, y: 731, width: 1080 });
  const box = toProfilePixelBox(REGIONS['summary-battles'].box, 1905, 1911, layout);
  assert.deepEqual(box, { x: 733, y: 740, width: 34, height: 20 });
});

test('regions: profile layoutのpixel/relative変換は往復できる', () => {
  const layout = layoutFromSummaryBox({ x: 459, y: 1094, width: 1620 });
  const source = { x: 939, y: 1108, width: 51, height: 30 };
  const rel = profilePixelBoxToRel(source, layout);
  assert.deepEqual(toProfilePixelBox(rel, 2538, 2955, layout), source);
});

test('regions: lower gridの列幅変更をseason/historyへ個別反映する', () => {
  const layout = {
    ...layoutFromSummaryBox({ x: 413, y: 731, width: 1080 }),
    season: { x: 413, width: 330, referenceX: 413, referenceWidth: 371 },
    history: { x: 765, width: 728, referenceX: 806, referenceWidth: 687 },
  };
  const season = toProfilePixelBox(REGIONS['season-2-games'].box, 1905, 1911, layout, 'season');
  const history = toProfilePixelBox(REGIONS['history-1-kda'].box, 1905, 1911, layout, 'history');
  assert.equal(season.x, 638);
  assert.equal(history.x, 1145);
  const rel = profilePixelBoxToRel(history, layout, 'history');
  assert.deepEqual(toProfilePixelBox(rel, 1905, 1911, layout, 'history'), history);
});

test('regions: padPixelBoxは画像外に出ない', () => {
  const box = toPixelBox(REGIONS['profile-name'].box, REFERENCE_SIZE.width, REFERENCE_SIZE.height);
  const padded = padPixelBox(box, REFERENCE_SIZE.width, REFERENCE_SIZE.height);
  assert.ok(padded.x >= 0);
  assert.ok(padded.y >= 0);
  assert.ok(padded.x + padded.width <= REFERENCE_SIZE.width);
  assert.ok(padded.y + padded.height <= REFERENCE_SIZE.height);
});

test('regions: clampPixelBoxが範囲外を補正する', () => {
  const clamped = clampPixelBox({ x: 1900, y: -5, width: 100, height: 50 }, 1905, 1976);
  assert.equal(clamped.x, 1900);
  assert.equal(clamped.y, 0);
  assert.ok(clamped.width >= 1);
});

test('regions: 全グループのキーがREGIONSに存在する', () => {
  for (const group of REGION_GROUPS) {
    for (const key of group.keys) {
      assert.ok(REGIONS[key], `missing region: ${key}`);
    }
  }
  // 履歴5行×14フィールド+シーズン5行分が定義されている
  assert.equal(Object.keys(REGIONS).filter((k) => k.startsWith('history-')).length, 5 * 14);
  assert.equal(Object.keys(REGIONS).filter((k) => /^season-\d+-/.test(k)).length, 15);
});

// ---- ctc-decode ----

const LABELS = ['\0', '1', '2', '5', 'O', ' ', 'X'];

function makeLogits(frames, choices, classes = LABELS.length) {
  // choices: フレームごとの [bestIndex, secondIndex]
  const data = new Float32Array(frames * classes).fill(-10);
  for (let t = 0; t < frames; t += 1) {
    const [best, second] = choices[t] ?? [CTC_BLANK_INDEX, -1];
    data[t * classes + best] = 8;
    if (second >= 0) data[t * classes + second] = 4;
  }
  return data;
}

test('ctc: 連続同一文字の折りたたみとblank除去', () => {
  // 1 1 blank 2 2 → "12"
  const logits = makeLogits(5, [[1, 2], [1, 2], [0, 1], [2, 1], [2, 1]]);
  const decoded = decodeCtc(logits, 5, LABELS.length, LABELS);
  assert.equal(decoded.text, '12');
  assert.ok(decoded.confidence > 0.9);
});

test('ctc: whitelistが許可文字に制限する', () => {
  // フレーム0-1は'O'(index 4)が最強。2位は'2'(index 2)だがwhitelistで禁止
  // → 許可クラスでは blank が最上位になり何も排出されない
  const logits = makeLogits(2, [[4, 2], [4, 2]]);
  const mask = buildAllowedMask(LABELS, '5 X');
  const decoded = decodeCtc(logits, 2, LABELS.length, LABELS, mask);
  assert.equal(decoded.text, '');
});

test('ctc: whitelistが数字を保護する(1がOに化けない)', () => {
  // best=1('1'), second=4('O') → whitelist '125 ' でも '1' のまま。
  // 連続同一indexはCTC折りたたまれるため、blank区切りで '111' になる
  const logits = makeLogits(5, [[1, 4], [0], [1, 4], [0], [1, 4]]);
  const mask = buildAllowedMask(LABELS, '125 ');
  const decoded = decodeCtc(logits, 5, LABELS.length, LABELS, mask);
  assert.equal(decoded.text, '111');
});

test('ctc: 低マージンフレームから代替候補を生成する', () => {
  const classes = LABELS.length;
  const data = new Float32Array(2 * classes).fill(-10);
  // フレーム0: '1' がわずかに優位(代替: '2')
  data[0 + 1] = 5;
  data[0 + 2] = 4.9;
  // フレーム1: '5'
  data[classes + 3] = 8;
  const decoded = decodeCtc(data, 2, classes, LABELS);
  assert.equal(decoded.text, '15');
  assert.ok(decoded.alternatives.includes('25'), `alternatives: ${decoded.alternatives}`);
});

test('ctc: buildLabelsが辞書+blank+空白を作る', () => {
  const labels = buildLabels('あ\nい\nう');
  assert.deepEqual(labels, ['\0', 'あ', 'い', 'う', ' ']);
});

// ---- numeric ----

test('numeric: パーセント・カンマ・サフィックスのパース', () => {
  assert.equal(parseNumericText('42.0%').value, 42.0);
  assert.equal(parseNumericText('6,970').value, 6970);
  assert.equal(parseNumericText('112').value, 112);
  const k = parseNumericText('44k', { allowKSuffix: true });
  assert.equal(k.hadSuffix, true);
  assert.equal(k.text, '44k');
  assert.equal(k.value, null);
  assert.equal(parseNumericText('7.1k', { allowKSuffix: true }).text, '7.1k');
  assert.equal(parseNumericText('abc').value, null);
});

test('numeric: KDA分解', () => {
  const kda = parseKda('5 / 5 / 0');
  assert.deepEqual(kda, { ko: 5, assist: 5, interrupt: 0 });
  assert.deepEqual(parseKda('garbage'), { ko: null, assist: null, interrupt: null });
});

test('numeric: Rankテキスト分解', () => {
  const rank = parseRankText('Ultra: Class 5');
  assert.equal(rank.tier, 'Ultra');
  assert.equal(rank.class, 5);
  const rank2 = parseRankText('マスター');
  assert.equal(rank2.tier, 'Master');
  assert.equal(parseRankText('Unknown').tier, null);
});

test('numeric: UID抽出', () => {
  assert.equal(parseUid('ID: #TEST001'), '#TEST001');
  assert.equal(parseUid('#test001'), '#TEST001');
  assert.equal(parseUid('no id here'), null);
});

// ---- confidence ----

test('confidence: Wins+Losses≈Battles のクロスバリデーション', () => {
  const ok = crossValidateSummary({ winRate: 42.0, battles: 112, wins: 47, losses: 65, mvpRate: 25.9 });
  assert.equal(ok.checks[0].ok, true);
  assert.ok(ok.adjustments.battles > 0);

  const bad = crossValidateSummary({ winRate: 42.0, battles: 120, wins: 47, losses: 65, mvpRate: 25.9 });
  assert.equal(bad.checks[0].ok, false);
  assert.ok(bad.adjustments.battles < 0);
});

test('confidence: Win%≈Wins/Battles のクロスバリデーション', () => {
  const ok = crossValidateSummary({ winRate: 42.0, battles: 112, wins: 47, losses: 65, mvpRate: 25.9 });
  const winRateCheck = ok.checks.find((c) => c.id === 'winRate≈wins/battles');
  assert.equal(winRateCheck.ok, true);

  const bad = crossValidateSummary({ winRate: 90.0, battles: 112, wins: 47, losses: 65, mvpRate: 25.9 });
  assert.equal(bad.checks.find((c) => c.id === 'winRate≈wins/battles').ok, false);
});

test('confidence: levelForの色分けしきい値', () => {
  assert.equal(levelFor(0.95), CONFIDENCE_LEVELS.HIGH);
  assert.equal(levelFor(0.8), CONFIDENCE_LEVELS.MEDIUM);
  assert.equal(levelFor(0.5), CONFIDENCE_LEVELS.LOW);
});

test('confidence: applyAdjustmentsが0..1にクランプする', () => {
  const adjusted = applyAdjustments({ a: 0.99, b: 0.1 }, { a: 0.05, b: -0.5 });
  assert.equal(adjusted.a, 1);
  assert.equal(adjusted.b, 0);
});

// ---- screen-detector ----

test('screen: アンカー一致でサポート判定', () => {
  const anchors = [
    { key: 'a', anchor: 'WIN%', text: 'WIN%', confidence: 0.9 },
    { key: 'b', anchor: 'BATTLES', text: 'BATTLES', confidence: 0.9 },
    { key: 'c', anchor: 'STREAKS', text: 'STREAKS', confidence: 0.9 },
    { key: 'd', anchor: 'SEASON POKEMON', text: 'SEASON POKEMON', confidence: 0.9 },
  ];
  const score = scoreScreenAnchors(anchors);
  assert.equal(score.matched, 4);
  assert.ok(isSupportedScreen(score));
});

test('screen: 無関係な画面を拒否する', () => {
  const anchors = [
    { key: 'a', anchor: 'WIN%', text: 'RANKINGS', confidence: 0.9 },
    { key: 'b', anchor: 'BATTLES', text: 'HOME', confidence: 0.9 },
    { key: 'c', anchor: 'STREAKS', text: '', confidence: 0.9 },
    { key: 'd', anchor: 'SEASON POKEMON', text: '', confidence: 0.9 },
  ];
  const score = scoreScreenAnchors(anchors);
  assert.ok(!isSupportedScreen(score));
});

// ---- normalizer ----

function sampleOcrResult() {
  const field = (regionKey, text, confidence) => ({
    regionKey, label: '', mode: '', text, confidence, alternatives: [], method: 'line', box: { x: 0, y: 0, width: 10, height: 10 }, timings: {}, totalMs: 1,
  });
  return {
    anchors: [],
    profile: {
      name: field('profile-name', 'テストプレイヤー1', 0.98),
      guild: field('profile-guild', 'GUILD テストギルド', 0.95),
      uid: field('profile-uid', 'ID: #TEST001', 0.97),
      favoritePokemon: field('profile-favorite-pokemon', 'Reshiram', 0.99),
      rank: field('profile-rank', 'Ultra: Class 5', 0.96),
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
      streaks: field('summary-streaks', 'STREAKS CURRENT 0 LOSS 3 BEST 7', 0.9),
    },
    seasonPokemon: [
      { slot: 1, name: field('season-1-name', 'Reshiram', 0.97), games: field('season-1-games', '28', 0.99), winRate: field('season-1-win-rate', '67.9', 0.99) },
      { slot: 2, name: field('season-2-name', 'Gengar', 0.97), games: field('season-2-games', '15', 0.99), winRate: field('season-2-win-rate', '33.3', 0.99) },
    ],
    matchHistory: [
      {
        slot: 1,
        time: field('history-1-time', 'about 7 hours ago', 0.9),
        map: field('history-1-map', 'Theia Sky Ruins...', 0.9),
        mode: field('history-1-mode', 'Trio', 0.95),
        badge: field('history-1-badge', 'Surrendered', 0.9),
        level: field('history-1-level', '13', 0.95),
        topValue: field('history-1-topValue', '478', 0.98),
        bottomValue: field('history-1-bottomValue', '288', 0.98),
        kda: field('history-1-kda', '5 / 5 / 0', 0.97),
        damage: field('history-1-damage', '44k', 0.97),
        damagePct: field('history-1-damagePct', '21%', 0.97),
        damageTaken: field('history-1-damageTaken', '43k', 0.97),
        damageTakenPct: field('history-1-damageTakenPct', '20%', 0.97),
        healing: field('history-1-healing', '7.1k', 0.97),
        healingPct: field('history-1-healingPct', '16%', 0.97),
      },
    ],
  };
}

test('normalizer: OCR結果が既存import schemaへ正規化される', () => {
  const { entry, profile, summary } = normalizeOcrResult(sampleOcrResult());
  assert.deepEqual(entry, {
    name: 'テストプレイヤー1',
    uid: '#TEST001',
    rank: 'Ultra',
    rank_class: 5,
    rank_points: null,
    win_rate: 42,
    battles: 112,
    wins: 47,
    losses: 65,
    mvp_rate: 25.9,
    mvps: 29,
    knockouts: 516,
    score: 6970,
    streak_current: 0,
    streak_loss: 3,
    streak_best: 7,
    guild: 'テストギルド',
    favorite_pokemon: 'Reshiram',
  });
  assert.equal(profile.guild, 'テストギルド');
  assert.equal(profile.rankTier, 'Ultra');
  assert.equal(profile.rankClass, 5);
  assert.equal(summary.score, 6970);
  assert.deepEqual(summary.streakCurrent, 0);
  assert.equal(summary.streakLoss, 3);
  assert.equal(summary.streakBest, 7);
});

test('normalizer: 整合するサマリーはconfidenceがブーストされる', () => {
  const { fields } = normalizeOcrResult(sampleOcrResult());
  // 47+65=112 と winRate 42.0≈47/112=41.96 が成立 → ブースト
  assert.ok(fields.battles.confidence > 0.99);
});

test('normalizer: 不整合サマリーはconfidenceが低下する', () => {
  const ocr = sampleOcrResult();
  ocr.summary.wins.text = '57'; // 57+65=122 ≠ 112
  const { fields, crossValidation } = normalizeOcrResult(ocr);
  assert.equal(crossValidation.some((c) => !c.ok), true);
  assert.ok(fields.battles.confidence < 0.9);
  assert.equal(fields.wins.level, 'low');
});

test('normalizer: 対戦履歴行がパースされる', () => {
  const { matchHistory } = normalizeOcrResult(sampleOcrResult());
  const row = matchHistory[0];
  assert.equal(row.relativeTime, 'about 7 hours ago');
  assert.equal(row.map, 'Theia Sky Ruins');
  assert.equal(row.mode, 'Trio');
  assert.equal(row.badge, 'Surrendered');
  assert.equal(row.level, 13);
  assert.equal(row.topValue, 478);
  assert.equal(row.bottomValue, 288);
  assert.deepEqual({ ko: row.ko, assist: row.assist, interrupt: row.interrupt }, { ko: 5, assist: 5, interrupt: 0 });
  assert.equal(row.damage, '44k');
  assert.equal(row.damagePct, '21%');
  assert.equal(row.healing, '7.1k');
});

test('normalizer: シーズンポケモン行がパースされる', () => {
  const { seasonPokemon } = normalizeOcrResult(sampleOcrResult());
  assert.equal(seasonPokemon[0].name, 'Reshiram');
  assert.equal(seasonPokemon[0].games, 28);
  assert.equal(seasonPokemon[0].winRate, 67.9);
  assert.equal(seasonPokemon[1].name, 'Gengar');
});

// ---- det-postprocess ----

test('det: 確率マップから2つのテキスト領域を抽出する', () => {
  const width = 100;
  const height = 60;
  const prob = new Float32Array(width * height);
  const paint = (x0, y0, w, h) => {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) {
        prob[y * width + x] = 0.9;
      }
    }
  };
  paint(10, 10, 40, 8); // 行1
  paint(20, 40, 50, 8); // 行2
  const boxes = extractBoxes(prob, height, width);
  assert.equal(boxes.length, 2);
  // y昇順
  assert.ok(boxes[0].y < boxes[1].y);
  // unclipでわずかに膨張する
  assert.ok(boxes[0].x <= 10);
  assert.ok(boxes[0].width >= 40);
});

test('det: boxThresh未満の弱い領域は棄却される', () => {
  const width = 50;
  const height = 30;
  const prob = new Float32Array(width * height);
  for (let y = 5; y < 12; y += 1) {
    for (let x = 5; x < 30; x += 1) {
      prob[y * width + x] = 0.35; // thresh超え・boxThresh未満
    }
  }
  assert.equal(extractBoxes(prob, height, width).length, 0);
});

// ---- pokemon-list ----

test('pokemon: 完全一致とファジー照合', () => {
  assert.equal(matchPokemonName('Reshiram').name, 'Reshiram');
  assert.equal(matchPokemonName('reshiram').similarity, 1);
  const fuzzy = matchPokemonName('Gengr');
  assert.equal(fuzzy.name, 'Gengar');
  assert.ok(matchPokemonName('ZZZZZZZ').name === null || matchPokemonName('ZZZZZZZ').similarity < 0.5);
});

test('pokemon: リストに主要ポケモンが含まれる', () => {
  const names = new Set(POKEMON_NAMES.map((p) => p.name));
  for (const expected of ['Reshiram', 'Gengar', 'Pikachu', 'Zacian', 'Lapras']) {
    assert.ok(names.has(expected), `missing: ${expected}`);
  }
});
