import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEAM_BUILDER_CONFIG,
  buildTeams,
  pairwisePredictWin,
  partitionSignature,
} from '../core/team-builder.js';
import { RATING_CONFIG } from '../core/rating.js';

function* twoTeamPartitions(n) {
  const half = n / 2;
  const rest = [];
  for (let i = 1; i < n; i += 1) rest.push(i);
  function* combos(arr, take, start, cur) {
    if (cur.length === take) {
      yield [...cur];
      return;
    }
    for (let i = start; i <= arr.length - (take - cur.length); i += 1) {
      cur.push(arr[i]);
      yield* combos(arr, take, i + 1, cur);
      cur.pop();
    }
  }
  for (const c of combos(rest, half - 1, 0, [])) {
    const a = [0, ...c];
    const b = rest.filter((i) => !c.includes(i));
    yield [a, b];
  }
}

function enumerateTwoTeamSplits(n, attrOf) {
  const rows = [];
  for (const [a, b] of twoTeamPartitions(n)) {
    const teamA = a.map((i) => ({ mu: attrOf(i).mu, sigma: attrOf(i).sigma }));
    const teamB = b.map((i) => ({ mu: attrOf(i).mu, sigma: attrOf(i).sigma }));
    const sumA = a.reduce((s, i) => s + attrOf(i).mu, 0);
    const sumB = b.reduce((s, i) => s + attrOf(i).mu, 0);
    rows.push({
      a,
      b,
      fairness: Math.abs(pairwisePredictWin(teamA, teamB) - 0.5),
      strengthSumGap: Math.abs(sumA - sumB),
    });
  }
  return rows;
}

function signatureOfGroups(groups) {
  // 生ロースター(oracle側)と出力プレイヤー(result側)の両方を受けける:
  // key が漏洩していればそれを優先し、無ければ v2 の名前派生ルールを再現する
  return partitionSignature(
    groups.map((group) =>
      group.map((p) => ({ key: p.key ?? `n:${String(p.name).trim().toLowerCase()}` }))
    )
  );
}

function signatureOf(result) {
  return signatureOfGroups(result.teams.map((team) => team.players));
}

test('mu優先: strengthはmu由来(30であって1800ではない)し分割はmuオラクルと一致', () => {
  const mus = [30, 15, 7.5, 3.75, 1.875, 0.9375, 0.46875, 0.234375, 0.1171875, 0.05859375];
  const ratingPerm = [0, 6, 2, 3, 4, 5, 1, 7, 8, 9];
  const ratings = ratingPerm.map((j) => 60 * mus[j]);
  const roster = mus.map((mu, i) => ({
    name: `M${String(i).padStart(2, '0')}`,
    mu,
    rating: ratings[i],
    sigma: 3,
  }));

  const result = buildTeams(roster, { teamCount: 2 });

  for (const team of result.teams) {
    for (const p of team.players) {
      const source = roster.find((r) => r.name === p.name);
      assert.equal(p.strength, source.mu, `${p.name}: strength must come from mu`);
    }
  }
  const m00 = result.teams.flatMap((t) => t.players).find((p) => p.name === 'M00');
  assert.equal(m00.strength, 30);
  assert.equal(m00.rating, 1800);

  const solo = buildTeams([{ name: 'Solo', mu: 30, rating: 1800, sigma: 3 }]);
  assert.equal(solo.teams[0].players[0].strength, 30);

  const muRows = enumerateTwoTeamSplits(10, (i) => ({ mu: mus[i], sigma: 3 })).sort(
    (x, y) => x.fairness - y.fairness
  );
  const ratingRows = enumerateTwoTeamSplits(10, (i) => ({ mu: ratings[i], sigma: 3 })).sort(
    (x, y) => x.strengthSumGap - y.strengthSumGap
  );
  const muUniqueMargin = muRows[1].fairness - muRows[0].fairness;
  assert.ok(
    muUniqueMargin > TEAM_BUILDER_CONFIG.FAIRNESS_EPS,
    `mu optimum not unique beyond FAIRNESS_EPS: ${muUniqueMargin}`
  );
  const ratingUniqueMargin = ratingRows[1].strengthSumGap - ratingRows[0].strengthSumGap;
  assert.ok(ratingUniqueMargin > 1e-9, `rating optimum not unique: ${ratingUniqueMargin}`);

  const muOracleSig = signatureOfGroups([
    muRows[0].a.map((i) => roster[i]),
    muRows[0].b.map((i) => roster[i]),
  ]);
  const ratingOracleSig = signatureOfGroups([
    ratingRows[0].a.map((i) => roster[i]),
    ratingRows[0].b.map((i) => roster[i]),
  ]);
  assert.notEqual(
    muOracleSig,
    ratingOracleSig,
    'scenario broken: mu-optimal and rating-optimal partitions coincide'
  );

  assert.equal(signatureOf(result), muOracleSig);
  assert.ok(
    Math.abs(result.overall.worstPairDeviation - muRows[0].fairness) < 1e-9,
    `achieved=${result.overall.worstPairDeviation} muOracle=${muRows[0].fairness}`
  );

  assert.ok(result.meta.scoreParts, 'meta.scoreParts missing');
  assert.equal(typeof result.meta.scoreParts.fairness, 'number');
  assert.equal(typeof result.meta.scoreParts.secondary, 'number');
});

test('辞書式ガード: ロールのみ改善する分割はfairness大幅悪化を伴うため選ばれない', () => {
  const mus = [120, 100, 26, 24, 22, 20, 18, 10];
  const defenderIdx = new Set([0, 7]);
  const roster = mus.map((mu, i) => ({
    name: `L${i}`,
    mu,
    sigma: 3,
    role: defenderIdx.has(i) ? 'Defender' : undefined,
  }));
  const playersPerTeam = roster.length / 2;

  const rows = enumerateTwoTeamSplits(8, (i) => ({ mu: mus[i], sigma: 3 })).map((row) => {
    const defA = row.a.filter((i) => defenderIdx.has(i)).length;
    const defB = row.b.filter((i) => defenderIdx.has(i)).length;
    return { ...row, roleTerm: Math.abs(defA - defB) / playersPerTeam };
  });
  rows.sort((x, y) => x.fairness - y.fairness);
  const best = rows[0];
  assert.ok(
    rows[1].fairness - best.fairness > TEAM_BUILDER_CONFIG.FAIRNESS_EPS,
    'scenario broken: fairness optimum is not unique beyond FAIRNESS_EPS'
  );

  const rolePerfect = rows.filter((row) => row.roleTerm === 0);
  assert.ok(rolePerfect.length > 0, 'scenario broken: no role-perfect partition exists');
  const bestRolePerfectFairness = Math.min(...rolePerfect.map((row) => row.fairness));
  assert.ok(
    bestRolePerfectFairness - best.fairness > TEAM_BUILDER_CONFIG.FAIRNESS_EPS * 10,
    `role-perfect option must be clearly worse in fairness: gap=${
      bestRolePerfectFairness - best.fairness
    }`
  );
  assert.ok(best.roleTerm > 0, 'scenario broken: fairness optimum already role-balanced');

  const result = buildTeams(roster, {
    teamCount: 2,
    balanceRating: false,
    balanceUncertainty: false,
  });
  assert.equal(result.meta.optimizer.type, 'exact');
  assert.ok(
    result.overall.worstPairDeviation <= best.fairness + 1e-9,
    `achieved=${result.overall.worstPairDeviation} bestEnumerated=${best.fairness}`
  );
  assert.equal(
    signatureOf(result),
    signatureOfGroups([best.a.map((i) => roster[i]), best.b.map((i) => roster[i])])
  );
  assert.ok(
    Math.abs(result.meta.scoreParts.fairness - best.fairness) < 1e-9,
    `scoreParts.fairness=${result.meta.scoreParts.fairness} enumerated=${best.fairness}`
  );
  assert.equal(typeof result.meta.scoreParts.secondary, 'number');
});

test('reroll連鎖: 除外を重ねるごとに未除外の編成が返りrerollAcceptedが立つ', () => {
  const ratings = [1523, 1492, 1525, 1501, 1528, 1498, 1495, 1490, 1496, 1508];
  const makeRoster = () =>
    ratings.map((mu, i) => ({ name: `C${String(i).padStart(2, '0')}`, mu }));
  const tolerance = 0.1;

  const r1 = buildTeams(makeRoster(), { seed: 42, rerollTolerance: tolerance });
  const sig0 = signatureOf(r1);

  const r2 = buildTeams(makeRoster(), {
    seed: 42,
    rerollTolerance: tolerance,
    excludePartitions: [sig0],
  });
  const sig1 = signatureOf(r2);
  assert.notEqual(sig1, sig0);
  assert.equal(r2.meta.rerollAccepted, true);
  assert.ok(r2.teams.length === 2);
  assert.ok(
    r2.meta.fairness <= r1.meta.fairness + tolerance,
    `r2 fairness ${r2.meta.fairness} exceeds r1 ${r1.meta.fairness} + tolerance`
  );

  const r3 = buildTeams(makeRoster(), {
    seed: 42,
    rerollTolerance: tolerance,
    excludePartitions: [sig0, sig1],
  });
  const sig2 = signatureOf(r3);
  assert.notEqual(sig2, sig0);
  assert.notEqual(sig2, sig1);
  assert.equal(r3.meta.rerollAccepted, true);
  assert.ok(r3.teams.length === 2);
});

test('tolerance強制: 一意最適を除外すると代替がtolerance外でteams空・rerollRejected', () => {
  const mus = [32, 16, 8, 4, 2, 1, 0.5, 0.25, 0.125, 0.0625];
  const makeRoster = () =>
    mus.map((mu, i) => ({ name: `T${String(i).padStart(2, '0')}`, mu, sigma: 3 }));
  const tolerance = 0.01;

  const rows = enumerateTwoTeamSplits(10, (i) => ({ mu: mus[i], sigma: 3 })).sort(
    (x, y) => x.fairness - y.fairness
  );
  const bestFairness = rows[0].fairness;
  const secondFairness = rows[1].fairness;
  assert.ok(
    secondFairness - bestFairness > 2 * tolerance,
    `scenario broken: alternative only ${(secondFairness - bestFairness).toFixed(6)} worse`
  );

  const base = buildTeams(makeRoster());
  assert.ok(Math.abs(base.overall.worstPairDeviation - bestFairness) < 1e-9);
  const sig0 = signatureOf(base);

  const rerolled = buildTeams(makeRoster(), {
    excludePartitions: [sig0],
    rerollTolerance: tolerance,
  });
  assert.deepEqual(rerolled.teams, []);
  assert.equal(rerolled.meta.rerollRejected, true);
  assert.equal(rerolled.meta.rerollReason, 'no-alternative-within-tolerance');
  assert.equal(rerolled.meta.rerollAccepted, undefined);
  assert.equal('rerollExhausted' in rerolled.meta, false);
  assert.equal(rerolled.meta.rerollTolerance, tolerance);
  assert.equal(typeof rerolled.meta.bestFairnessAny, 'number');
  assert.equal(typeof rerolled.meta.bestFairnessNonExcluded, 'number');
  assert.ok(
    rerolled.meta.bestFairnessAny < rerolled.meta.bestFairnessNonExcluded,
    'unique optimum must beat every non-excluded alternative'
  );
  assert.ok(
    rerolled.meta.bestFairnessNonExcluded - rerolled.meta.bestFairnessAny > tolerance,
    'diagnostics must satisfy the complement of the acceptance rule'
  );
});

test('除外なしパス: 同一入力でも除外がなければ従来どおりteamsが返る', () => {
  const mus = [32, 16, 8, 4, 2, 1, 0.5, 0.25, 0.125, 0.0625];
  const roster = mus.map((mu, i) => ({ name: `T${String(i).padStart(2, '0')}`, mu, sigma: 3 }));

  const result = buildTeams(roster);
  assert.equal(result.teams.length, 2);
  const names = result.teams.flatMap((team) => team.players.map((p) => p.name));
  assert.equal(new Set(names).size, 10);
  assert.equal(result.meta.rerollRejected, undefined);
  assert.equal(result.meta.rerollAccepted, undefined);
  assert.equal('rerollReason' in result.meta, false);
  assert.equal('rerollExhausted' in result.meta, false);

  const rows = enumerateTwoTeamSplits(10, (i) => ({ mu: mus[i], sigma: 3 })).sort(
    (x, y) => x.fairness - y.fairness
  );
  assert.ok(result.overall.worstPairDeviation <= rows[0].fairness + 1e-9);
});
