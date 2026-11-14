/**
 * 初期レート算定v2のunit test (要件§22 + §41 Rating)。
 * 検証済み参照値(winRate null)と INITIAL_RATING_CONFIG 由来の式挙動を検証する。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { RATING_CONFIG } from '../core/rating.js';
import {
  INITIAL_RATING_CONFIG,
  computeInitialRating,
  shrunkWinRate,
  winAdjustment,
} from '../core/initial-rating.js';
import { validateEntry } from '../core/validation.js';
import { rankScore } from '../core/rank-model.js';
import {
  currentRating,
  ensureRating,
  reseedUnplayedRatings,
  registerEntry,
  saveRating,
} from '../core/player-service.js';
import { latestExternalStats } from '../core/external-stats.js';

const SIGMA0 = RATING_CONFIG.SIGMA0;
const EPS = 1e-9;
const ADJ_MAX = INITIAL_RATING_CONFIG.WINRATE_ADJUSTMENT_ABS_MAX;
const HUGE_BATTLES = 1_000_000_000;

/** 検証済み参照値(μ、winRate null)。 */
const ORDERED_CASES = Object.freeze([
  { label: 'BeginnerC5', entry: { rank: 'Beginner', rankClass: 5 }, expected: 17.0 },
  { label: 'BeginnerC1', entry: { rank: 'Beginner', rankClass: 1 }, expected: 19.2 },
  { label: 'GreatC5', entry: { rank: 'Great', rankClass: 5 }, expected: 19.75 },
  { label: 'ExpertC3', entry: { rank: 'Expert', rankClass: 3 }, expected: 23.6 },
  { label: 'VeteranC2', entry: { rank: 'Veteran', rankClass: 2 }, expected: 26.9 },
  { label: 'UltraC5', entry: { rank: 'Ultra', rankClass: 5 }, expected: 28.0 },
  { label: 'UltraC1', entry: { rank: 'Ultra', rankClass: 1 }, expected: 30.2 },
  { label: 'Master0', entry: { rank: 'Master', rankPoints: 0 }, expected: 30.75 },
  { label: 'Master527', entry: { rank: 'Master', rankPoints: 527 }, expected: 32.199 },
  { label: 'Master999', entry: { rank: 'Master', rankPoints: 999 }, expected: 33.497 },
  { label: 'Legend1000', entry: { rank: 'Legend', rankPoints: 1000 }, expected: 33.5 },
  { label: 'Legend3004', entry: { rank: 'Legend', rankPoints: 3004 }, expected: 36.057 },
  { label: 'Legend9999', entry: { rank: 'Legend', rankPoints: 9999 }, expected: 38.17255320709581 },
]);

function makeDb() {
  return openDatabase(':memory:');
}

test('§22 ランク進行は全順序リストで厳密に単調増加(Master999<Legend1000境界を明示)', () => {
  const computed = ORDERED_CASES.map(({ label, entry, expected }) => ({
    label,
    expected,
    ...computeInitialRating(entry),
  }));

  for (const { label, expected, mu } of computed) {
    assert.ok(
      Math.abs(mu - expected) <= 1e-3,
      `${label}: mu=${mu} は検証済み参照値 ${expected} と一致するべき`,
    );
  }

  for (let i = 0; i < computed.length - 1; i += 1) {
    const lo = computed[i];
    const hi = computed[i + 1];
    assert.ok(
      hi.mu - lo.mu > EPS,
      `${lo.label}(${lo.mu}) < ${hi.label}(${hi.mu}) であるべき`,
    );
  }

  const master999 = computed.find((c) => c.label === 'Master999');
  const legend1000 = computed.find((c) => c.label === 'Legend1000');
  assert.ok(master999.mu < legend1000.mu, 'Master999 < Legend1000 の境界');
});

test('§22 MP進行: Master内とLegend log2は厳密単調増加する', () => {
  const m0 = computeInitialRating({ rank: 'Master', rankPoints: 0 }).mu;
  const m527 = computeInitialRating({ rank: 'Master', rankPoints: 527 }).mu;
  const m999 = computeInitialRating({ rank: 'Master', rankPoints: 999 }).mu;
  assert.ok(m527 - m0 > EPS, `Master MP 0<527: ${m0} < ${m527}`);
  assert.ok(m999 - m527 > EPS, `Master MP 527<999: ${m527} < ${m999}`);

  const l1000 = computeInitialRating({ rank: 'Legend', rankPoints: 1000 }).mu;
  const l3004 = computeInitialRating({ rank: 'Legend', rankPoints: 3004 }).mu;
  const l50000 = computeInitialRating({ rank: 'Legend', rankPoints: 50000 }).mu;
  const l99999 = computeInitialRating({ rank: 'Legend', rankPoints: 99999 }).mu;

  assert.ok(l3004 - l1000 > EPS, `Legend MP 1000<3004: ${l1000} < ${l3004}`);
  assert.ok(l50000 - l3004 > EPS, `Legend MP 3004<50000: ${l3004} < ${l50000}`);
  assert.ok(l99999 - l50000 > EPS, `Legend MP 50000<99999: ${l50000} < ${l99999}`);
});

test('§41 WinRate収縮: 2000戦で信頼度57.5%、補正は±2.5でclip、null→0', () => {
  const few = shrunkWinRate(80, 20);
  assert.ok(few < 53, `shrunkWinRate(80, 20)=${few} は modest (<53) であるべき`);

  const many = shrunkWinRate(80, 1000);
  assert.ok(many > few, `shrunkWinRate(80, 1000)=${many} > 少試合 ${few}`);

  // 厳密単調性: 試合数を増やすほど申告勝率(80%)へ近づき、収縮後値は厳密に増加する。
  const battlesSweep = [1, 10, 20, 50, 100, 200, 400, 800, 1000, 5000];
  const swrByBattles = battlesSweep.map((b) => shrunkWinRate(80, b));
  for (let i = 0; i < battlesSweep.length - 1; i += 1) {
    assert.ok(
      swrByBattles[i + 1] - swrByBattles[i] > EPS,
      `battles ${battlesSweep[i]}→${battlesSweep[i + 1]}: ${swrByBattles[i]} < ${swrByBattles[i + 1]}`,
    );
  }

  // sanity: 試合数十分(b=1000)なら収縮後値は常に「50と申告勝率の間」で、wr について単調増加。
  const wrSweep = [0, 20, 45, 50, 55, 75, 100];
  let prev = -Infinity;
  for (const wr of wrSweep) {
    const v = shrunkWinRate(wr, 1000);
    assert.ok(
      v >= Math.min(wr, 50) - EPS && v <= Math.max(wr, 50) + EPS,
      `wr=${wr}: shrunk=${v} は [min(wr,50), max(wr,50)] 内であるべき`,
    );
    assert.ok(v - prev > EPS, `shrunkWinRate(·,1000) は wr について単調増加: ${prev} < ${v}`);
    prev = v;
  }
  assert.equal(shrunkWinRate(50, 1000), 50, 'wr=50 は収縮で不変');

  const shrinkBattles = INITIAL_RATING_CONFIG.WINRATE_SHRINK_BATTLES;
  const reliability = (battles) => battles / (battles + shrinkBattles);
  assert.ok(Math.abs(reliability(2000) - 0.575) <= 1e-12, 'reliability(2000)=0.575');
  assert.ok(
    Math.abs(shrunkWinRate(70, 2000) - (50 + 20 * reliability(2000))) <= EPS,
    'spot: shrunkWinRate(70,2000)',
  );
  assert.ok(
    Math.abs(shrunkWinRate(90, 2000) - (50 + 40 * reliability(2000))) <= EPS,
    'spot: shrunkWinRate(90,2000)',
  );

  assert.equal(winAdjustment(100), ADJ_MAX, '上限はちょうど+2.5');
  assert.equal(winAdjustment(0), -ADJ_MAX, '下限はちょうど-2.5');
  assert.ok(Math.abs(winAdjustment(55) - 0.5) <= EPS, '内部値はclipされない');

  assert.equal(winAdjustment(shrunkWinRate(null, 987)), 0, 'winRate null → 補正0');
  assert.equal(winAdjustment(shrunkWinRate(null, null)), 0, 'winRate/試合数 null → 補正0');

  const base = computeInitialRating({ rank: 'Expert', rankClass: 3 });
  const withNull = computeInitialRating({
    rank: 'Expert',
    rankClass: 3,
    winRate: null,
    battles: 555,
  });
  assert.equal(withNull.mu, base.mu, 'winRate null は μ を変えない');
});

test('§41 勝率補正の効果は±2.5に制限、大差ランクギャップは逆転しない', () => {
  const anchors = [
    { rank: 'Beginner', rankClass: 5 },
    { rank: 'Expert', rankClass: 3 },
    { rank: 'Ultra', rankClass: 1 },
    { rank: 'Master', rankPoints: 0 },
    { rank: 'Master', rankPoints: 999 },
    { rank: 'Legend', rankPoints: 3004 },
    { rank: 'Legend', rankPoints: 9999 },
  ];
  for (const entry of anchors) {
    const base = computeInitialRating(entry).mu;
    const best = computeInitialRating({ ...entry, winRate: 80, battles: HUGE_BATTLES }).mu;
    const worst = computeInitialRating({ ...entry, winRate: 20, battles: HUGE_BATTLES }).mu;
    assert.ok(best - base <= ADJ_MAX + EPS, `${JSON.stringify(entry)}: +方向は≤2.5`);
    assert.ok(base - worst <= ADJ_MAX + EPS, `${JSON.stringify(entry)}: -方向は≤2.5`);
    assert.ok(best - worst <= 2 * ADJ_MAX + EPS, `${JSON.stringify(entry)}: 全振幅は≤5`);
  }

  // 非逆転は「±2.5の最大振幅5でも埋まらない大差ギャップ」にのみ主張する。
  // 隣接ステップ差(0.55)は極端な勝率補正で逆転し得る(docs/rating-system.md §5.4 の仕様通り)。
  const ultraBest = computeInitialRating({
    rank: 'Ultra',
    rankClass: 1,
    winRate: 80,
    battles: HUGE_BATTLES,
  }).mu;
  const legendCapWorst = computeInitialRating({
    rank: 'Legend',
    rankPoints: 9999,
    winRate: 20,
    battles: HUGE_BATTLES,
  }).mu;
  assert.ok(
    legendCapWorst > ultraBest,
    `Legend9999(worst)=${legendCapWorst} > UltraC1(best)=${ultraBest} であるべき`,
  );

  const beginnerBest = computeInitialRating({
    rank: 'Beginner',
    rankClass: 5,
    winRate: 80,
    battles: HUGE_BATTLES,
  }).mu;
  const expertC1Worst = computeInitialRating({
    rank: 'Expert',
    rankClass: 1,
    winRate: 20,
    battles: HUGE_BATTLES,
  }).mu;
  assert.ok(
    expertC1Worst > beginnerBest,
    `ExpertC1(worst)=${expertC1Worst} > BeginnerC5(best)=${beginnerBest} であるべき`,
  );
});

test('隣接ステップ(0.55)は極端な勝率補正で逆転し得る: 振幅は5で有界', () => {
  const maxAdj = winAdjustment(shrunkWinRate(100, HUGE_BATTLES));
  const minAdj = winAdjustment(shrunkWinRate(0, HUGE_BATTLES));
  assert.equal(Math.abs(maxAdj - minAdj), 5, `全振幅 |${maxAdj}-(${minAdj})| はちょうど5`);
});

test('current 60% + all-time peak 40%、peak欠落はcurrent fallback、current欠落はMU0', () => {
  const current = rankScore('Ultra', 5, null);
  const peak = rankScore('Legend', null, 3004);
  const weighted = computeInitialRating({
    rank: 'Ultra', rankClass: 5,
    peakRank: 'Legend', peakRankPoints: 3004,
  });
  assert.ok(Math.abs(weighted.mu - (17 + 0.55 * (0.6 * current + 0.4 * peak))) < EPS);
  assert.equal(
    computeInitialRating({ rank: 'Ultra', rankClass: 5 }).mu,
    computeInitialRating({
      rank: 'Ultra', rankClass: 5, peakRank: 'Ultra', peakRankClass: 5,
    }).mu
  );
  assert.equal(
    computeInitialRating({ peakRank: 'Legend', peakRankPoints: 3004 }).mu,
    RATING_CONFIG.MU0
  );
});

test('§41 同じ80%でも試合数が多い方が初期μは厳密に高い', () => {
  const fewGames = computeInitialRating({
    rank: 'Veteran',
    rankClass: 2,
    winRate: 80,
    battles: 10,
  });
  const manyGames = computeInitialRating({
    rank: 'Veteran',
    rankClass: 2,
    winRate: 80,
    battles: 1000,
  });
  assert.ok(
    manyGames.mu - fewGames.mu > EPS,
    `many(${manyGames.mu}) > few(${fewGames.mu})`,
  );
});

test('§41 σポリシー: あらゆる入力でσは常にSIGMA0(9999系入力を含む)', () => {
  const cases = [
    {},
    ...ORDERED_CASES.map(({ entry }) => entry),
    { rank: 'Legend', rating: 9999 },
    { rank: 'Veteran', rankClass: 2, winRate: 100, battles: HUGE_BATTLES },
    { rank: 'Legend', rankPoints: 99999, winRate: 0, battles: HUGE_BATTLES },
  ];
  for (const entry of cases) {
    const { sigma } = computeInitialRating(entry);
    assert.ok(
      Math.abs(sigma - SIGMA0) <= 1e-12,
      `sigma for ${JSON.stringify(entry)}: ${sigma} は ${SIGMA0} 固定であるべき`,
    );
  }
});

test('既存プレイヤーは再シードされない: update解決でもcurrentRating(μ/games)は保持', () => {
  const db = makeDb();
  const created = registerEntry(
    db,
    validateEntry({ name: 'Persist', rank: 'Veteran', rank_class: 2 }),
    { action: 'create' },
    {}
  );
  const playerId = created.player.id;

  const xRow = ensureRating(db, playerId);
  const expectedX = computeInitialRating(
    validateEntry({ name: 'Persist', rank: 'Veteran', rank_class: 2 }).data
  ).mu;
  assert.equal(xRow.mu, expectedX, 'create時の初期μはv2式どおり');
  assert.equal(xRow.games, 0);

  const yMu = 42.25;
  saveRating(db, playerId, { mu: yMu, sigma: SIGMA0 }, 12);
  const yRow = currentRating(db, playerId);
  assert.equal(yRow.mu, yMu);
  assert.equal(yRow.games, 12);

  registerEntry(
    db,
    validateEntry({
      name: 'Persist',
      rank: 'Legend',
      rank_points: 3004,
      win_rate: 65,
      battles: 777,
    }),
    { action: 'update', playerId },
    { source: 'ocr-test' }
  );

  const after = currentRating(db, playerId);
  assert.equal(after.id, yRow.id, 'rating行は置き換わらない');
  assert.equal(after.mu, yMu, '新外部スタッツで再初期化されない');
  assert.equal(after.games, 12, 'gamesは保持される');
});

test('games=0は最新プロフィールで再seedし、既知peakを欠落・低い入力で失わない', () => {
  const db = makeDb();
  const created = registerEntry(
    db,
    validateEntry({ name: 'Reseed', rank: 'Legend', rank_points: 3004 }),
    { action: 'create' },
    { source: 'manual' }
  );
  const playerId = created.player.id;
  const before = currentRating(db, playerId);
  assert.equal(latestExternalStats(db, playerId).peak_rank, 'Legend');

  registerEntry(
    db,
    validateEntry({ name: 'Reseed', rank: 'Ultra', rank_class: 1 }),
    { action: 'update', playerId },
    { source: 'ocr' }
  );
  const carried = latestExternalStats(db, playerId);
  assert.equal(carried.peak_rank, 'Legend');
  assert.equal(carried.peak_rank_points, 3004);
  const after = currentRating(db, playerId);
  assert.equal(after.id, before.id);
  assert.equal(
    after.mu,
    computeInitialRating({
      rank: 'Ultra', rankClass: 1, peakRank: 'Legend', peakRankPoints: 3004,
    }).mu
  );
  assert.ok(after.sigma >= before.sigma, 'reseedでsigmaを下げない');

  registerEntry(
    db,
    validateEntry({
      name: 'Reseed', rank: 'Ultra', rank_class: 1,
      peak_rank: 'Master', peak_rank_points: 900,
    }),
    { action: 'update', playerId },
    { source: 'manual' }
  );
  assert.equal(latestExternalStats(db, playerId).peak_rank, 'Legend');
  assert.equal(latestExternalStats(db, playerId).peak_rank_points, 3004);
});

test('同一fingerprintの再送は保存されない入力でgames=0レートを変更しない', () => {
  const db = makeDb();
  const first = registerEntry(
    db,
    validateEntry({ name: 'FingerprintSeed', rank: 'Master', rank_points: 500 }),
    { action: 'create' },
    { source: 'ocr', fingerprint: 'same-shot' }
  );
  const before = currentRating(db, first.player.id);

  registerEntry(
    db,
    validateEntry({
      name: 'FingerprintSeed',
      rank: 'Legend', rank_points: 3004,
      peak_rank: 'Legend', peak_rank_points: 3004,
    }),
    { action: 'update', playerId: first.player.id },
    { source: 'ocr', fingerprint: 'same-shot' }
  );

  const after = currentRating(db, first.player.id);
  assert.equal(after.mu, before.mu);
  assert.equal(latestExternalStats(db, first.player.id).rank, 'Master');
});

test('起動時backfillは既存games=0だけを最新プロフィール式へ揃える', () => {
  const db = makeDb();
  const zero = registerEntry(
    db,
    validateEntry({
      name: 'LegacyZero', rank: 'Master', rank_points: 500,
      peak_rank: 'Legend', peak_rank_points: 3004,
      win_rate: 55, battles: 2000,
    }),
    { action: 'create' },
    { source: 'manual' }
  );
  const played = registerEntry(
    db,
    validateEntry({ name: 'Played', rank: 'Master', rank_points: 500 }),
    { action: 'create' },
    { source: 'manual' }
  );
  db.prepare('UPDATE player_ratings SET mu = 1 WHERE player_id = ? AND is_current = 1').run(
    zero.player.id
  );
  saveRating(db, played.player.id, { mu: 31, sigma: 4 }, 2);

  assert.equal(reseedUnplayedRatings(db), 1);
  assert.equal(
    currentRating(db, zero.player.id).mu,
    computeInitialRating({
      rank: 'Master', rankPoints: 500,
      peakRank: 'Legend', peakRankPoints: 3004,
      winRate: 55, battles: 2000,
    }).mu
  );
  assert.equal(currentRating(db, played.player.id).mu, 31);
  assert.equal(currentRating(db, played.player.id).sigma, 4);
});

test('旧入力エイリアス: rating===rank_points、snake_caseキーも同一結果', () => {
  const legacy = computeInitialRating({ rank: 'Master', rating: 900 });
  const snake = computeInitialRating({ rank: 'Master', rank_points: 900 });
  const camel = computeInitialRating({ rank: 'Master', rankPoints: 900 });
  assert.equal(snake.mu, legacy.mu);
  assert.equal(camel.mu, legacy.mu);

  const legacyLegend = computeInitialRating({ rank: 'Legend', rating: 3004 });
  assert.equal(
    computeInitialRating({ rank: 'Legend', rank_points: 3004 }).mu,
    legacyLegend.mu
  );

  const wrCamel = computeInitialRating({
    rank: 'Ultra',
    rankClass: 1,
    winRate: 80,
    battles: 400,
  });
  const wrSnake = computeInitialRating({
    rank: 'Ultra',
    rank_class: 1,
    win_rate: 80,
    battles: 400,
  });
  assert.equal(wrSnake.mu, wrCamel.mu);
});

/**
 * 較正スイープ: 勝率補正の影響範囲を分布として固定する(値は変更しない)。
 * ±2.5mu が約9ランクステップ分に相当すること、隣接クラスでは順序逆転が
 * 起こり得ること、10ステップ以上離れると保たれることを回帰として記録し、
 * 将来のcalibration(±1.0/±1.5案など)はこのテストの conscious な更新で行う。
 */
test('較正スイープ: 勝率補正は有界・単調で分布が記録される', () => {
  const ranks = [
    { rank: 'Beginner', rankClass: 5 },
    { rank: 'Expert', rankClass: 1 },
    { rank: 'Veteran', rankClass: 5 },
    { rank: 'Ultra', rankClass: 1 },
    { rank: 'Master', rankPoints: 500 },
  ];
  const battlesList = [0, 50, 400, 2000, 100000];
  const winRates = [0, 30, 50, 70, 100];
  let maxAbsAdjust = 0;
  let maxPairSwing = 0;
  for (const rank of ranks) {
    let previousMu = -Infinity;
    for (const winRate of winRates) {
      for (const battles of battlesList) {
        const { mu } = computeInitialRating({ ...rank, winRate, battles });
        const base = computeInitialRating({ ...rank }).mu;
        const adjust = mu - base;
        assert.ok(
          Math.abs(adjust) <= ADJ_MAX + 1e-9,
          `補正は±${ADJ_MAX}以内: ${JSON.stringify(rank)} wr=${winRate} b=${battles} adjust=${adjust}`
        );
        maxAbsAdjust = Math.max(maxAbsAdjust, Math.abs(adjust));
      }
      const muAt = (b) => computeInitialRating({ ...rank, winRate, battles: b }).mu;
      // 同一rank・同一勝率なら試合数が多いほど申告勝率側へ寄る(50%超なら上昇)。
      if (winRate > 50) assert.ok(muAt(2000) >= muAt(50) - 1e-9);
      if (winRate < 50) assert.ok(muAt(2000) <= muAt(50) + 1e-9);
      // 同一rank・同一試合数なら勝率に単調。
      const mu = computeInitialRating({ ...rank, winRate, battles: 2000 }).mu;
      assert.ok(mu >= previousMu - 1e-9, '勝率に単調であるべき');
      previousMu = mu;
    }
  }
  // 両極端(+2.5 vs -2.5)の振れ幅は最大5.0mu = 約9.09ステップ分。
  for (const rank of ranks) {
    const hi = computeInitialRating({ ...rank, winRate: 100, battles: HUGE_BATTLES }).mu;
    const lo = computeInitialRating({ ...rank, winRate: 0, battles: HUGE_BATTLES }).mu;
    maxPairSwing = Math.max(maxPairSwing, hi - lo);
  }
  assert.ok(maxAbsAdjust <= ADJ_MAX + 1e-9);
  assert.ok(maxPairSwing <= 2 * ADJ_MAX + 1e-9);
  assert.ok(
    maxPairSwing / INITIAL_RATING_CONFIG.MU_PER_RANK_SCORE <= 9.1,
    `最大振れ幅は約9ステップ分以内: ${maxPairSwing}`
  );
  // 既知の限界の両側: 隣接ステップは逆転し得るが、10ステップ差は保たれる。
  const lower = computeInitialRating({ rank: 'Expert', rankClass: 1, winRate: 100, battles: HUGE_BATTLES }).mu;
  const upper = computeInitialRating({ rank: 'Veteran', rankClass: 5, winRate: 0, battles: HUGE_BATTLES }).mu;
  assert.ok(lower > upper, '隣接ステップ(ExpertC1/VeteranC5)は極端な勝率で逆転し得る(既知の限界)');
  const farLower = computeInitialRating({ rank: 'Expert', rankClass: 5, winRate: 100, battles: HUGE_BATTLES }).mu;
  const farUpper = computeInitialRating({ rank: 'Ultra', rankClass: 1, winRate: 0, battles: HUGE_BATTLES }).mu;
  assert.ok(farLower < farUpper, '10ステップ差(ExpertC5/UltraC1)は極端な勝率でも保たれる');
});
