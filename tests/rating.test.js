import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RATING_CONFIG,
  confidenceLabel,
  createInitialRating,
  conservativeValue,
  displayRate,
  matchQuality,
  rateTeams,
} from '../core/rating.js';

test('初期mu/sigmaはTrueSkill既定値', () => {
  const rating = createInitialRating();
  assert.equal(rating.mu, 25);
  assert.ok(Math.abs(rating.sigma - 25 / 3) < 1e-9);
});

test('勝者チームのmuは上昇し敗者は低下する', () => {
  const winner = createInitialRating();
  const loser = createInitialRating();
  const [[newWinner], [newLoser]] = rateTeams([[winner], [loser]], [0, 1]);
  assert.ok(newWinner.mu > winner.mu, 'winner mu should increase');
  assert.ok(newLoser.mu < loser.mu, 'loser mu should decrease');
});

test('sigmaは試合後に収束する', () => {
  let a = createInitialRating();
  let b = createInitialRating();
  for (let i = 0; i < 10; i += 1) {
    [[a], [b]] = rateTeams([[a], [b]], [i % 2 === 0 ? 0 : 1, i % 2 === 0 ? 1 : 0]);
  }
  assert.ok(a.sigma < RATING_CONFIG.SIGMA0, 'sigma should shrink after games');
  assert.ok(b.sigma < RATING_CONFIG.SIGMA0);
});

test('番狂わせでは大きく動き、想定通りの結果では小さく動く', () => {
  const strong = { mu: 40, sigma: 2 };
  const weak = { mu: 20, sigma: 2 };
  const [[upsetStrong], [upsetWeak]] = rateTeams([[strong], [weak]], [1, 0]);
  const [[expectedStrong], [expectedWeak]] = rateTeams([[strong], [weak]], [0, 1]);
  const upsetDelta = Math.abs(upsetStrong.mu - strong.mu) + Math.abs(upsetWeak.mu - weak.mu);
  const expectedDelta = Math.abs(expectedStrong.mu - strong.mu) + Math.abs(expectedWeak.mu - weak.mu);
  assert.ok(upsetDelta > expectedDelta * 3, `upset ${upsetDelta} vs expected ${expectedDelta}`);
});

test('実力が近いチーム同士の変化量より差が大きい方が小さい', () => {
  const a = { mu: 25, sigma: 4 };
  const b = { mu: 25.5, sigma: 4 };
  const c = { mu: 35, sigma: 4 };
  const d = { mu: 20, sigma: 4 };
  const [[closeA]] = rateTeams([[a], [b]], [0, 1]);
  const [[farA]] = rateTeams([[c], [d]], [0, 1]);
  const closeDelta = Math.abs(closeA.mu - a.mu);
  const farDelta = Math.abs(farA.mu - c.mu);
  assert.ok(farDelta < closeDelta);
});

test('draw(rank一致)で両者ほぼ同等に更新される', () => {
  const a = createInitialRating();
  const b = createInitialRating();
  const [[newA], [newB]] = rateTeams([[a], [b]], [0, 0]);
  assert.ok(Math.abs(newA.mu - newB.mu) < 1e-9);
});

test('5vs5のチーム戦が扱える', () => {
  const teamA = Array.from({ length: 5 }, () => createInitialRating());
  const teamB = Array.from({ length: 5 }, () => ({ mu: 30, sigma: 6 }));
  const [ratedA, ratedB] = rateTeams([teamA, teamB], [0, 1]);
  assert.equal(ratedA.length, 5);
  assert.equal(ratedB.length, 5);
  for (const player of ratedA) assert.ok(player.mu > 25);
  for (const player of ratedB) assert.ok(player.mu < 30);
});

test('任意人数チーム(3vs3vs3)も扱える', () => {
  const teams = Array.from({ length: 3 }, (_, i) =>
    Array.from({ length: 3 }, () => ({ mu: 25 + i * 2, sigma: 7 }))
  );
  const rated = rateTeams(teams, [0, 1, 2]);
  assert.equal(rated.length, 3);
  for (const team of rated) assert.equal(team.length, 3);
});

test('表示レート: 既定プレイヤーは1000基準(μ-3σの「6」問題を回避)', () => {
  const newbie = createInitialRating();
  // mu=25 sigma=8.33 の raw mu-3sigma は 0 近くになるが、表示は1000基準
  assert.ok(conservativeValue(newbie) < 1);
  assert.equal(displayRate(newbie), 1000);
});

test('表示レートは確定強者で高く出る(mu基準・sigma不使用)', () => {
  const confirmed = { mu: 35, sigma: 2.5 };
  assert.equal(displayRate(confirmed), 1000 + (35 - RATING_CONFIG.MU0) * 60);
});

test('表示レートはmuに単調: 未対戦なら旧式と一致する', () => {
  // sigma === SIGMA0 のとき 3*SIGMA0 === MU0 なので新旧一致する。
  for (const mu of [17, 25, 30.2, 33.5, 36.057]) {
    const value = { mu, sigma: RATING_CONFIG.SIGMA0 };
    assert.equal(displayRate(value), Math.round(1000 + conservativeValue(value) * 60));
  }
  // sigma が縮むと旧式と乖離する (旧式は表示にsigmaを含む)。
  const played = { mu: 35, sigma: 2.5 };
  assert.notEqual(displayRate(played), Math.round(1000 + conservativeValue(played) * 60));
});

test('表示レートは勝者で上昇・敗者で低下する(敗北時上昇の回帰)', () => {
  const winner = { mu: 25, sigma: 8 };
  const loser = { mu: 25, sigma: 8 };
  const [[newWinner], [newLoser]] = rateTeams([[winner], [loser]], [0, 1]);
  assert.ok(displayRate(newWinner) > displayRate(winner), 'winner display must increase');
  assert.ok(displayRate(newLoser) < displayRate(loser), 'loser display must decrease');
  // 想定外の敗北(番狂わせで敗北)でも表示は低下する。
  const strong = { mu: 35, sigma: 3 };
  const weak = { mu: 20, sigma: 3 };
  const [[upsetLoser], [upsetWinner]] = rateTeams([[strong], [weak]], [1, 0]);
  assert.ok(displayRate(upsetLoser) < displayRate(strong));
  assert.ok(displayRate(upsetWinner) > displayRate(weak));
});

test('Confidenceラベルの境界', () => {
  const lowSigma = { sigma: 3 };
  assert.equal(confidenceLabel(lowSigma, 20), 'High');
  assert.equal(confidenceLabel(lowSigma, 10), 'Medium');
  assert.equal(confidenceLabel({ sigma: 8 }, 50), 'Low');
  assert.equal(confidenceLabel({ sigma: 2 }, 3), 'Low');
});

test('matchQuality: 均衡な組で高く、偏った組で低い', () => {
  const even = matchQuality([
    [{ mu: 25, sigma: 4 }],
    [{ mu: 25, sigma: 4 }],
  ]);
  const lopsided = matchQuality([
    [{ mu: 40, sigma: 3 }],
    [{ mu: 15, sigma: 3 }],
  ]);
  assert.ok(even > 0.9);
  assert.ok(lopsided < 0.2);
});
