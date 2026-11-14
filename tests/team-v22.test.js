import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEAM_BUILDER_CONFIG,
  DEFAULT_STRENGTH,
  buildTeams,
  pairwisePredictWin,
  partitionSignature,
  selectWithinFairnessBand,
} from '../core/team-builder.js';
import { RATING_CONFIG } from '../core/rating.js';

/**
 * Splits n indexed players into two unordered teams of n/2, player 0 pinned
 * to side A (C(n-1, n/2-1) partitions, no mirror duplicates).
 */
function* twoTeamSplits(half) {
  const rest = [];
  for (let i = 1; i < half * 2; i += 1) rest.push(i);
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
    yield [a, rest.filter((i) => !c.includes(i))];
  }
}

function signatureOfGroupsByName(groups) {
  return partitionSignature(
    groups.map((group) =>
      group.map((p) => ({ key: p.key ?? `n:${String(p.name ?? '').toLowerCase()}` }))
    )
  );
}

function signatureOf(result) {
  return signatureOfGroupsByName(result.teams.map((team) => team.players));
}

test('fallback strength: DEFAULT_STRENGTH===MU0(25)、unknown参加者はstrength25/sigmaSIGMA0で中堅扱い', () => {
  assert.equal(DEFAULT_STRENGTH, RATING_CONFIG.MU0);
  assert.equal(DEFAULT_STRENGTH, 25);

  const regMus = [17, 19, 23, 25, 27, 30, 32, 34, 36];
  const regSigma = (i) => 2 + i * 0.5;
  const roster = regMus.map((mu, i) => ({
    name: `M${String(i).padStart(2, '0')}`,
    mu,
    sigma: regSigma(i),
  }));
  roster.push({ name: 'UNK' });

  const solo = buildTeams([{ name: 'SoloOnly' }]);
  assert.equal(solo.teams[0].players[0].strength, RATING_CONFIG.MU0);
  assert.equal(solo.teams[0].aggregateSigma, Number(RATING_CONFIG.SIGMA0.toFixed(4)));

  const result = buildTeams(roster, { teamCount: 2 });
  assert.equal(result.meta.optimizer.type, 'exact');
  for (const team of result.teams) {
    for (const p of team.players) {
      assert.ok(p.strength <= 40, `${p.name}: strength ${p.strength} exceeds mu scale`);
    }
  }
  const unknown = result.teams.flatMap((team) => team.players).find((p) => p.name === 'UNK');
  assert.ok(unknown, 'unknown participant missing from output');
  assert.equal(unknown.strength, 25);
  assert.notEqual(unknown.strength, 1500);

  const ratWith = (uVal) => {
    const rat = regMus.map((mu, i) => ({ mu, sigma: regSigma(i) }));
    rat.push({ mu: uVal, sigma: RATING_CONFIG.SIGMA0 });
    return rat;
  };
  const rankedRows = (uVal) => {
    const rat = ratWith(uVal);
    const rows = [];
    for (const [a, b] of twoTeamSplits(5)) {
      const dev = Math.abs(pairwisePredictWin(a.map((i) => rat[i]), b.map((i) => rat[i])) - 0.5);
      rows.push({ a, b, dev, key: [...a].sort((x, y) => x - y).join(',') });
    }
    return rows.sort((x, y) => x.dev - y.dev);
  };
  const rows25 = rankedRows(25);
  const best25 = rows25[0];
  assert.ok(
    rows25[1].dev - best25.dev > TEAM_BUILDER_CONFIG.FAIRNESS_EPS,
    `scenario broken: v=25 optimum not unique beyond eps (${rows25[1].dev - best25.dev})`
  );
  assert.ok(Math.abs(result.overall.worstPairDeviation - best25.dev) < 1e-9);
  assert.equal(signatureOf(result), signatureOfGroupsByName([
 best25.a.map((i) => ({ name: i === 9 ? 'unk' : `m${String(i).padStart(2, '0')}` })),
 best25.b.map((i) => ({ name: i === 9 ? 'unk' : `m${String(i).padStart(2, '0')}` })),
  ]));

  const rows17 = rankedRows(17);
  const best17 = rows17[0];
  assert.ok(
    rows17[1].dev - best17.dev > TEAM_BUILDER_CONFIG.FAIRNESS_EPS,
    'scenario broken: v=17 optimum not unique beyond eps'
  );
  const sharesTeam = (row, x, y) =>
    row.a.includes(x) === row.a.includes(y) && (row.a.includes(x) || row.b.includes(x));
  assert.ok(sharesTeam(best17, 9, 5), 'at mu=17 the unknown must join the mu-30 cluster');
  assert.ok(!sharesTeam(best25, 9, 5), 'at mu=25 the optimizer outcome flips');
  const argmin17 = new Set(
    rows17.filter((r) => r.dev <= best17.dev + 1e-9).map((r) =>
      signatureOfGroupsByName([
 r.a.map((i) => ({ name: i === 9 ? 'unk' : `m${String(i).padStart(2, '0')}` })),
 r.b.map((i) => ({ name: i === 9 ? 'unk' : `m${String(i).padStart(2, '0')}` })),
      ])
    )
  );
  assert.ok(!argmin17.has(signatureOf(result)), 'chosen partition must be optimal only under strength 25');

  const unknownTeam = result.teams.find((team) => team.players.some((p) => p.name === 'UNK'));
  const otherTeam = result.teams.find((team) => team !== unknownTeam);
  assert.ok(
    Math.abs(unknownTeam.averageMu - 25) <= Math.abs(otherTeam.averageMu - 25) + 1e-9,
    'unknown lands with the average-mu-nearest group'
  );
});

test('comparator単体: selectWithinFairnessBandのアンカー・順序独立・同点タイブレーク', () => {
  const anchor = [
    { fairness: 0, secondary: 100 },
    { fairness: 0.0009, secondary: 50 },
    { fairness: 0.0018, secondary: 0 },
  ];
  const winner = selectWithinFairnessBand(anchor, 1e-3);
  assert.equal(winner.fairness, 0.0009);
  assert.equal(winner.secondary, 50);
  assert.ok(winner.secondary !== 0, 'outside-band zero-secondary entry must not win');
  assert.ok(winner.secondary !== 100, 'higher-secondary in-band entry must not win');

  const rotations = [
    [anchor[1], anchor[2], anchor[0]],
    [anchor[2], anchor[0], anchor[1]],
    [...anchor].reverse(),
    [anchor[1], anchor[0], anchor[2]],
  ];
  for (const order of rotations) {
    const w = selectWithinFairnessBand(order, 1e-3);
    assert.deepEqual(
      { fairness: w.fairness, secondary: w.secondary },
      { fairness: 0.0009, secondary: 50 },
      'winner must be independent of input order (non-transitivity cured)'
    );
  }

  const tagged = selectWithinFairnessBand(
    [
      { fairness: 0.001, secondary: 5, tag: 'first' },
      { fairness: 0.001, secondary: 5, tag: 'second' },
    ],
    1e-3
  );
  assert.equal(tagged.tag, 'first', 'bit-equal ties fall back to earliest entry');

  const fairTie = selectWithinFairnessBand(
    [
      { fairness: 0.0008, secondary: 7 },
      { fairness: 0.0002, secondary: 7 },
    ],
    1e-3
  );
  assert.equal(fairTie.fairness, 0.0002, 'equal secondaries tie-break toward lower fairness');

  const boundary = selectWithinFairnessBand(
    [
      { fairness: 0, secondary: 5 },
      { fairness: 0.001, secondary: 3 },
      { fairness: 0.0011, secondary: 1 },
    ],
    1e-3
  );
  assert.equal(boundary.secondary, 3, 'band is inclusive of minFairness+eps and excludes beyond it');
});

test('comparator end-to-end: n=8 [4,4] 全35分割のバンド選択がbuildTeamsの厳密解と一致', () => {
  const mus = [22.812, 30.613, 35.452, 29.755, 23.205, 22.04, 23.433, 35.222];
  const sigmas = [6.521, 2.079, 7.285, 3.085, 7.016, 7.68, 2.299, 2.668];
  const roles = ['Tank', 'Tank', 'Tank', 'Damage', 'Damage'];
  const unionRoles = ['Tank', 'Damage'];
  const cfg = TEAM_BUILDER_CONFIG;

  const rat = mus.map((mu, i) => ({ mu, sigma: sigmas[i], role: roles[i] ?? null }));
  const rows = [];
  for (const [a, b] of twoTeamSplits(4)) {
    const ga = a.map((i) => rat[i]);
    const gb = b.map((i) => rat[i]);
    const fairness = Math.abs(pairwisePredictWin(ga, gb) - 0.5);
    let secondary = 0;
    const avgs = [ga, gb].map((g) => g.reduce((s, p) => s + p.mu, 0) / g.length);
    const avgMin = Math.min(...avgs);
    const avgMax = Math.max(...avgs);
    const overall = avgs.reduce((s, v) => s + v, 0) / 2;
    secondary += cfg.MU_SPREAD_WEIGHT * (overall !== 0 ? (avgMax - avgMin) / Math.abs(overall) : avgMax - avgMin);
    const aggs = [ga, gb].map((g) => Math.sqrt(g.reduce((s, p) => s + p.sigma ** 2, 0)));
    const mean = aggs.reduce((s, v) => s + v, 0) / 2;
    if (mean > 0) secondary += cfg.UNCERTAINTY_WEIGHT * ((Math.max(...aggs) - Math.min(...aggs)) / mean);
    let rawRoles = 0;
    for (const role of unionRoles) {
      const counts = [ga, gb].map((g) => g.filter((p) => p.role === role).length);
      rawRoles += Math.max(...counts) - Math.min(...counts);
    }
    secondary += cfg.ROLE_WEIGHT * (rawRoles / 4);
    const keyOf = (side) => side.split(',').map((i) => `n${i}`);
    rows.push({
      a: [...a].sort((x, y) => x - y).join(','),
      b: [...b].sort((x, y) => x - y).join(','),
      sig: signatureOfGroupsByName([a.map((i) => ({ name: `n${i}` })), b.map((i) => ({ name: `n${i}` }))]),
      fairness,
      secondary,
    });
  }

  const minFairness = Math.min(...rows.map((r) => r.fairness));
  const band = rows.filter((r) => r.fairness <= minFairness + cfg.FAIRNESS_EPS);
  assert.ok(band.length >= 2, 'scenario broken: fairness band degenerate');
  const rawArgmin = rows.reduce((w, r) => (r.fairness < w.fairness ? r : w));
  const expected = selectWithinFairnessBand(
    rows.map(({ a, b, fairness, secondary }) => ({ a, b, fairness, secondary })),
    cfg.FAIRNESS_EPS
  );
  const expectedRow = rows.find(
    (r) => r.a === expected.a && r.b === expected.b && r.secondary === expected.secondary
  );
  assert.ok(expectedRow, 'selector verdict must be one of the enumerated entries');
  assert.ok(expectedRow.fairness <= minFairness + cfg.FAIRNESS_EPS, 'verdict inside band');
  assert.equal(
    expectedRow.secondary,
    Math.min(...band.map((r) => r.secondary)),
    'verdict carries the minimum secondary within the band'
  );
  assert.ok(expectedRow.a !== rawArgmin.a, 'scenario broken: secondary never overrode fairness in-band');
  assert.ok(
    expectedRow.fairness > rawArgmin.fairness &&
      expectedRow.fairness - rawArgmin.fairness <= cfg.FAIRNESS_EPS,
    'counterexample shape: worse-but-in-band fairness beats on secondary'
  );

  const roster = rat.map((p, i) => ({
    name: `N${i}`,
    mu: p.mu,
    sigma: p.sigma,
    ...(p.role ? { role: p.role } : {}),
  }));
  const result = buildTeams(roster, { teamCount: 2 });
  assert.equal(result.meta.optimizer.type, 'exact');
  assert.equal(signatureOf(result), expectedRow.sig);
  assert.ok(
    Math.abs(result.meta.scoreParts.secondary - expectedRow.secondary) < 1e-9,
    `scoreParts.secondary=${result.meta.scoreParts.secondary} mirrored=${expectedRow.secondary}`
  );
  assert.equal(typeof result.meta.scoreParts.fairness, 'number');
  assert.ok(
    Math.abs(result.overall.worstPairDeviation - expectedRow.fairness) < 1e-9,
    'reported worstPairDeviation matches probability-space oracle'
  );
});

test('baseline binding: rerollBaselineWPDがゲート参照を下回ればrun品質と無関係に拒否される', () => {
  const mus = [32, 16, 8, 4, 2, 1, 0.5, 0.25, 0.125, 0.0625];
  const makeRoster = () =>
    mus.map((mu, i) => ({ name: `B${String(i).padStart(2, '0')}`, mu, sigma: 3 }));

  const rat = mus.map((mu) => ({ mu, sigma: 3 }));
  const devs = [];
  for (const [a, b] of twoTeamSplits(5)) {
    devs.push(Math.abs(pairwisePredictWin(a.map((i) => rat[i]), b.map((i) => rat[i])) - 0.5));
  }
  devs.sort((x, y) => x - y);

  const tolerance = 0.05;
  const r1 = buildTeams(makeRoster());
  const wpd0 = r1.overall.worstPairDeviation;
  const sig0 = signatureOf(r1);
  assert.ok(Math.abs(wpd0 - devs[0]) < 1e-9, 'r1 hits the unrestricted optimum');
  assert.ok(devs[1] - devs[0] > tolerance * 0.5, 'scenario broken: optimum not decisively unique');
  assert.equal('rerollReferenceWPD' in r1.meta, false, 'no exclusions -> no reroll gate echo');

  const r2 = buildTeams(makeRoster(), {
    excludePartitions: [sig0],
    rerollTolerance: tolerance,
  });
  assert.equal(r2.meta.rerollAccepted, true);
  assert.equal(r2.teams.length, 2);
  const wpdR2 = r2.overall.worstPairDeviation;
  assert.ok(wpdR2 > wpd0, 'rerolled solution is strictly worse than the excluded optimum');
  assert.ok(wpdR2 <= wpd0 + tolerance, 'but within tolerance of the run reference');
  assert.ok(Math.abs(r2.meta.rerollReferenceWPD - wpd0) < 1e-9);

  const r3 = buildTeams(makeRoster(), {
    excludePartitions: [sig0],
    rerollTolerance: tolerance,
    rerollBaselineWPD: wpd0 * 0.5,
  });
  assert.deepEqual(r3.teams, []);
  assert.equal(r3.meta.rerollRejected, true);
  assert.equal(r3.meta.rerollReason, 'no-alternative-within-tolerance');
  assert.ok(Math.abs(r3.meta.rerollReferenceWPD - wpd0 * 0.5) < 1e-9);
  assert.ok(Math.abs(r3.meta.bestFairnessAny - wpd0) < 1e-9);
  assert.ok(
    r3.meta.bestFairnessNonExcluded > wpd0 * 0.5 + tolerance,
    'candidates exceed the artificial baseline even though they beat run-quality gates'
  );
  assert.ok(Math.abs(r3.overall.worstPairDeviation - wpd0) < 1e-9);

  const r4 = buildTeams(makeRoster(), {
    excludePartitions: [sig0],
    rerollTolerance: tolerance,
    rerollBaselineWPD: wpd0,
  });
  assert.equal(r4.meta.rerollAccepted, true);
  assert.equal(r4.teams.length, 2);
  assert.ok(Math.abs(r4.meta.rerollReferenceWPD - wpd0) < 1e-9);
  assert.equal(signatureOf(r4), signatureOf(r2), 'baseline at run quality reproduces the r2 solution');
  assert.equal(r4.meta.rerollTolerance, tolerance);
});

test('tournament remainder: 23人で倍数エラー(teamCount明示も不可)/25人は[5x5]/genericは[5,5,5,5,3]', () => {
  const players = (count, start = 1200) =>
    Array.from({ length: count }, (_, i) => ({
      name: `T${String(i).padStart(2, '0')}`,
      mu: start + i * 37 % 400,
    }));

  assert.throws(() => buildTeams(players(23), { mode: 'tournament' }), /大会モード/);
  assert.throws(
    () => buildTeams(players(23), { mode: 'tournament', teamCount: 5 }),
    /大会モード/
  );

  const twentyFive = buildTeams(players(25), { mode: 'tournament', timeLimitMs: 900, seed: 42 });
  assert.deepEqual(twentyFive.meta.sizes, [5, 5, 5, 5, 5]);
  assert.equal(twentyFive.teams.length, 5);
  for (const team of twentyFive.teams) {
    assert.equal(team.players.length, 5);
  }

  const explicitSplit = buildTeams(players(23), {
    teamCount: 5,
    teamSize: 5,
    timeLimitMs: 900,
    seed: 42,
  });
  assert.equal(explicitSplit.meta.sizes.length, 5);
  assert.equal(
    explicitSplit.meta.sizes.reduce((sum, size) => sum + size, 0),
    23
  );
  assert.equal(explicitSplit.teams.length, 5);
  assert.equal(
    explicitSplit.teams.reduce((sum, team) => sum + team.players.length, 0),
    23
  );

  const generic = buildTeams(players(23), { teamSize: 5, seed: 1, timeLimitMs: 700 });
  assert.deepEqual(generic.meta.sizes, [5, 5, 5, 5, 3]);

  const again = buildTeams(players(25), { mode: 'tournament', timeLimitMs: 900, seed: 42 });
  assert.deepEqual(
    again.teams.map((team) => team.players.map((p) => p.name).sort().join(',')).sort(),
    twentyFive.teams.map((team) => team.players.map((p) => p.name).sort().join(',')).sort(),
    'same-seed tournament builds must be deterministic'
  );
});
