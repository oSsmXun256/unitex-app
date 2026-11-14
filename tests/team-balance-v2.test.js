import test from 'node:test';
import assert from 'node:assert/strict';
import { predictWin } from 'openskill';
import { RATING_CONFIG } from '../core/rating.js';
import {
  TEAM_BUILDER_CONFIG,
  buildTeams,
  pairwisePredictWin,
  partitionSignature,
  resolveTeamSizes,
} from '../core/team-builder.js';

function players(count, start = 1000, step = 50) {
  return Array.from({ length: count }, (_, i) => ({
    name: `P${String(i).padStart(2, '0')}`,
    mu: start + i * step,
  }));
}

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function signatureOf(result) {
  return partitionSignature(result.teams.map((team) => team.players.map((p) => ({ key: p.key }))));
}

function signatureArray(result) {
  return result.teams.map((team) => team.players.map((p) => p.name).sort().join(',')).sort();
}

function teamIndexOfPlayer(result, name) {
  return result.teams.findIndex((team) => team.players.some((p) => p.name === name));
}

test('pairwisePredictWin: openskill predictWinと1e-9未満で一致(LCG決定論10ケース)', () => {
  const rng = lcg(20260825);
  const sizeCases = [
    [1, 1],
    [5, 5],
    [3, 5],
    [2, 4],
    [1, 3],
    [5, 5],
    [3, 3],
    [2, 2],
    [4, 5],
    [1, 5],
  ];
  for (const [sizeA, sizeB] of sizeCases) {
    const makeTeam = (n) =>
      Array.from({ length: n }, () => ({ mu: 10 + rng() * 35, sigma: 0.5 + rng() * 8.5 }));
    const teamA = makeTeam(sizeA);
    const teamB = makeTeam(sizeB);
    const expected = predictWin([teamA, teamB], {
      mu: RATING_CONFIG.MU0,
      sigma: RATING_CONFIG.SIGMA0,
      beta: RATING_CONFIG.BETA,
    })[0];
    const actual = pairwisePredictWin(teamA, teamB);
    assert.ok(
      Math.abs(actual - expected) < 1e-9,
      `sizes ${sizeA}v${sizeB}: actual=${actual} expected=${expected}`
    );
  }
});

test('サイズ解決: 既定/teamCount/teamSizeの各ケース', () => {
  assert.deepEqual(resolveTeamSizes(10), [5, 5]);
  assert.deepEqual(resolveTeamSizes(12), [6, 6]);
  assert.deepEqual(resolveTeamSizes(15), [5, 5, 5]);
  assert.deepEqual(resolveTeamSizes(20), [5, 5, 5, 5]);
  assert.deepEqual(resolveTeamSizes(7, { teamCount: 2 }), [4, 3]);
  assert.deepEqual(resolveTeamSizes(23, { teamSize: 5 }), [5, 5, 5, 5, 3]);
  assert.deepEqual(resolveTeamSizes(25, { teamSize: 5 }), [5, 5, 5, 5, 5]);
});

test('ビルドサイズ: 20人はヒューリスティック[5x4]、25人teamSize5は[5x5]', () => {
  const twenty = buildTeams(players(20));
  assert.deepEqual(twenty.meta.sizes, [5, 5, 5, 5]);
  assert.equal(twenty.meta.method, 'heuristic');
  const twentyFive = buildTeams(players(25), { teamSize: 5, timeLimitMs: 2000 });
  assert.deepEqual(twentyFive.meta.sizes, [5, 5, 5, 5, 5]);
  assert.ok(twentyFive.teams.every((team) => team.players.length === 5));
  const twentyThreeGeneric = buildTeams(players(23), { teamSize: 5 });
  assert.deepEqual(twentyThreeGeneric.meta.sizes, [5, 5, 5, 5, 3]);
});

test('決定論: 同一入力+同一seedならパーティション署名が完全一致', () => {
  const a = buildTeams(players(20), { seed: 7, timeLimitMs: 2500 });
  const b = buildTeams(players(20), { seed: 7, timeLimitMs: 2500 });
  assert.deepEqual(signatureArray(a), signatureArray(b));
  assert.equal(signatureOf(a), signatureOf(b));
});

test('公平性目的: mu 17..37でworstPairDeviation<=0.2かつpairwise数=K(K-1)/2', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `F${String(i).padStart(2, '0')}`,
    mu: 17 + (i * 20) / 9,
    sigma: RATING_CONFIG.SIGMA0,
  }));
  const result = buildTeams(roster);
  const k = result.teams.length;
  assert.equal(k, 2);
  assert.equal(result.overall.pairwise.length, (k * (k - 1)) / 2);
  assert.ok(
    result.overall.worstPairDeviation <= 0.2,
    `dev=${result.overall.worstPairDeviation}`
  );
  for (const pair of result.overall.pairwise) {
    assert.ok(pair.pA > 0 && pair.pA < 1, `pA out of range: ${pair.pA}`);
  }
});

test('公平性目的: 全員同muならworstPairDeviationは1e-9未満', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `E${String(i).padStart(2, '0')}`,
    mu: 25,
    sigma: RATING_CONFIG.SIGMA0,
  }));
  const result = buildTeams(roster);
  assert.ok(
    result.overall.worstPairDeviation < 1e-9,
    `dev=${result.overall.worstPairDeviation}`
  );
});

test('厳密オラクル: n=8 [4,4] 純粋公平性で全列挙最小値と一致', () => {
  const mus = [15, 18, 21, 24, 27, 30, 33, 36];
  const sigmas = [2, 3, 4, 5, 6, 7, 8, 9];
  const n = mus.length;
  let oracle = Infinity;
  const combo = [0, 1, 2, 3];
  for (;;) {
    const inA = new Set(combo);
    const teamA = combo.map((i) => ({ mu: mus[i], sigma: sigmas[i] }));
    const teamB = [];
    for (let i = 0; i < n; i += 1) {
      if (!inA.has(i)) teamB.push({ mu: mus[i], sigma: sigmas[i] });
    }
    const deviation = Math.abs(pairwisePredictWin(teamA, teamB) - 0.5);
    if (deviation < oracle) oracle = deviation;
    let i = 3;
    while (i >= 0 && combo[i] === n - (4 - i)) i -= 1;
    if (i < 0) break;
    combo[i] += 1;
    for (let j = i + 1; j < 4; j += 1) combo[j] = combo[j - 1] + 1;
  }
  const roster = mus.map((mu, i) => ({ name: `O${i}`, mu, sigma: sigmas[i] }));
  const result = buildTeams(roster, {
    teamCount: 2,
    balanceRating: false,
    balanceUncertainty: false,
    balanceRoles: false,
  });
  assert.equal(result.meta.optimizer.type, 'exact');
  assert.ok(
    Math.abs(result.overall.worstPairDeviation - oracle) < 1e-9,
    `achieved=${result.overall.worstPairDeviation} oracle=${oracle}`
  );
});

test('mustSeparate: 指定ペアは必ず別チームになる', () => {
  const result = buildTeams(players(10), {
    constraints: { mustSeparate: [['P00', 'P09']] },
  });
  const indexA = teamIndexOfPlayer(result, 'P00');
  const indexB = teamIndexOfPlayer(result, 'P09');
  assert.notEqual(indexA, -1);
  assert.notEqual(indexB, -1);
  assert.notEqual(indexA, indexB);
});

test('excludePartitions/reroll: 除外で別編成になりtoleranceはmetaに記録', () => {
  const roster = players(10);
  const first = buildTeams(roster);
  assert.equal(first.meta.rerollTolerance, TEAM_BUILDER_CONFIG.REROLL_TOLERANCE);
  const firstSignature = signatureOf(first);
  const second = buildTeams(roster, {
    excludePartitions: [firstSignature],
    rerollTolerance: 0.5,
  });
  assert.equal(second.meta.rerollTolerance, 0.5);
  assert.equal(second.meta.rerollAccepted, true);
  assert.ok(second.teams.length > 0);
  assert.notEqual(signatureOf(second), firstSignature);
});

test("mode:'tournament' プリセット: 25人 -> [5x5]、23人はteamCount明示有無によらずエラー", () => {
  assert.throws(
    () => buildTeams(players(23), { mode: 'tournament', timeLimitMs: 1500 }),
    /倍数|大会モード/
  );
  // 新契約: teamCount明示でも全チームサイズはbaseSize一律が必須(割り切れないなら拒否)
  assert.throws(
    () => buildTeams(players(23), { mode: 'tournament', teamCount: 5 }),
    /大会モード/
  );
  const result = buildTeams(players(25), { mode: 'tournament', timeLimitMs: 1500 });
  assert.deepEqual(result.meta.sizes, [5, 5, 5, 5, 5]);
  assert.ok(result.teams.every((team) => team.players.length === 5));
});

test('不確実性バランス: trueの方がaggregateSigmaのチーム間広がりが小さい', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `U${String(i).padStart(2, '0')}`,
    mu: 1500,
    sigma: i < 5 ? 8.3 : 2,
  }));
  const withBalance = buildTeams(roster, { balanceUncertainty: true });
  const withoutBalance = buildTeams(roster, { balanceUncertainty: false });
  const spread = (result) => {
    const aggregates = result.teams.map((team) => team.aggregateSigma);
    return Math.max(...aggregates) - Math.min(...aggregates);
  };
  assert.ok(
    spread(withBalance) < spread(withoutBalance),
    `with=${spread(withBalance)} without=${spread(withoutBalance)}`
  );
  const bigSigmaCounts = withBalance.teams.map(
    (team) => team.players.filter((p) => p.sigma > 5).length
  );
  assert.ok(
    Math.max(...bigSigmaCounts) - Math.min(...bigSigmaCounts) <= 1,
    `big-sigma split uneven: ${bigSigmaCounts.join('/')}`
  );
});

test('ロールバランス: ロールが分散されteams[].rolesに反映される', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `R${String(i).padStart(2, '0')}`,
    mu: 1000 + (i % 5) * 100,
    role: i < 2 ? 'Defender' : 'Attacker',
  }));
  const result = buildTeams(roster, { balanceRoles: true });
  for (const team of result.teams) {
    assert.ok(Array.isArray(team.roles) && team.roles.length > 0, `${team.name}: roles empty`);
    assert.ok(team.roles.includes('Defender'), `${team.name}: no defender in roles`);
    const defenders = team.players.filter((p) => p.role === 'Defender').length;
    assert.ok(defenders >= 1, `${team.name}: no defender player`);
  }
});

test('出力完全性: optimizer統計・レガシーキー・quality', () => {
  const rng = lcg(424242);
  const irregularRoster = Array.from({ length: 20 }, (_, i) => ({
    name: `X${String(i).padStart(2, '0')}`,
    mu: Math.round(800 + rng() * 800),
  }));
  const heuristicRun = buildTeams(irregularRoster, { timeLimitMs: 2500 });
  assert.equal(heuristicRun.meta.optimizer.type, 'heuristic');
  assert.ok(heuristicRun.meta.optimizer.iterations > 0, 'iterations must be positive');
  assert.ok(heuristicRun.meta.optimizer.elapsedMs >= 0, 'elapsedMs must be non-negative');
  assert.ok(heuristicRun.meta.optimizer.multiStarts >= 1, 'multiStarts must be >= 1');

  const qualityRoster = Array.from({ length: 10 }, (_, i) => ({
    name: `Q${String(i).padStart(2, '0')}`,
    mu: i % 2 === 0 ? 24.5 : 25.5,
    sigma: 4,
  }));
  const qualityRun = buildTeams(qualityRoster, { computeQuality: true, teamCount: 2 });
  assert.ok(
    typeof qualityRun.quality === 'number' && qualityRun.quality > 0.85 && qualityRun.quality <= 1,
    `quality invalid: ${qualityRun.quality}`
  );

  for (const result of [heuristicRun, qualityRun]) {
    assert.ok(typeof result.balanceDifferencePercent === 'number');
    for (const team of result.teams) {
      assert.ok(Array.isArray(team.players) && team.players.length > 0);
      for (let i = 0; i < team.players.length - 1; i += 1) {
        assert.ok(
          team.players[i].strength >= team.players[i + 1].strength,
          `${team.name}: players not sorted by strength desc`
        );
      }
      assert.ok(typeof team.averageStrength === 'number');
    }
  }
});
