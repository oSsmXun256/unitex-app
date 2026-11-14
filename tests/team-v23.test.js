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
 * team-v23 regression suite (owns ONLY this file).
 *
 * Covered landed-core behaviors:
 *  - mixed-scale guard: all-mu OK / rating-only throws / mu+rating-only throws /
 *    mu+{mu,rating} OK with mu precedence / unknown {} enters at MU0
 *  - tournament mode: EVERY resolved size must equal fixed teamSize=5, remainder
 *    chunks and non-5 explicit teamSize reject; generic mode keeps them
 *  - 3-team oracle: buildTeams fairness === brute-force enumerated minimum over
 *    ALL [3,3,3] partitions of n=9 (true probability-space worstPairDeviation
 *    via pairwisePredictWin), and the chosen partition equals the
 *    selectWithinFairnessBand verdict over all enumerated entries
 *  - partitionSignature delimiter escaping (',' '|' '%') — no component collapse
 *  - stable identity: 'i:'+String(id) else 'n:'+lowercase name; duplicate throw only
 *    for identical keys; same display name + distinct ids stay distinct players
 *  - exact-path running-band memory: determinism + batch-oracle equality survive
 *    leaf pruning when mustSeparate constraints are active
 */

const EPS = TEAM_BUILDER_CONFIG.FAIRNESS_EPS;

/** Canonical signature straight from a buildTeams result. */
function sigOfResult(result) {
  return partitionSignature(
    result.teams.map((team) => team.players.map((p) => ({ key: p.key })))
  );
}

/** Inverse of encodeKey's escaping (hex-case tolerant) — probe helper only. */
function decodeEscapes(s) {
  return s.replace(/%25/gi, '%').replace(/%2C/gi, ',').replace(/%7C/gi, '|');
}

// ---------------------------------------------------------------------------
// 1) MIXED SCALE quintet
// ---------------------------------------------------------------------------

test('mixed-scale #1: all-mu rosterはそのまま受理され、strengthは各muと一致', () => {
  const mus = [28, 24, 22, 18, 15, 12];
  const roster = mus.map((mu, i) => ({ name: `m${i}`, mu }));
  const result = buildTeams(roster, { teamCount: 2 });
  assert.equal(result.meta.optimizer.type, 'exact');
  assert.deepEqual(result.meta.sizes, [3, 3]);

  const byName = new Map(
    result.teams.flatMap((t) => t.players).map((p) => [p.name, p])
  );
  assert.equal(byName.size, 6);
  for (const [i, mu] of mus.entries()) {
    const p = byName.get(`m${i}`);
    assert.ok(p, `m${i} missing from output`);
    assert.equal(p.strength, mu, `m${i}: strength ${p.strength} !== mu ${mu}`);
  }
});

test('mixed-scale #2: all-rating-only(旧スケール)は明示エラー', () => {
  const ratings = [1900, 1600, 1450, 1300, 1150, 1000];
  const roster = ratings.map((rating, i) => ({ name: `r${i}`, rating }));
  assert.throws(() => buildTeams(roster, { teamCount: 2 }), /ratingのみ|mu/);
});

test('mixed-scale #3: muとrating-onlyの混在はrating単独入力として拒否される', () => {
  const roster = [
    { name: 'muA', mu: 30 },
    { name: 'muB', mu: 21 },
    { name: 'ratA', rating: 1800 },
    { name: 'ratB', rating: 1200 },
  ];
  assert.throws(() => buildTeams(roster, { teamCount: 2 }), /ratingのみ|mu/);
});

test('mixed-scale #4: mu+{mu,rating}は受理され、muが優先される(strength===mu)', () => {
  const roster = [
    { name: 'Dual', mu: 26, rating: 2400 },
    { name: 'a', mu: 29 },
    { name: 'b', mu: 23 },
    { name: 'c', mu: 19 },
    { name: 'd', mu: 15 },
    { name: 'e', mu: 11 },
  ];
  const result = buildTeams(roster, { teamCount: 2 });
  assert.equal(result.teams.length, 2);

  const dual = result.teams.flatMap((t) => t.players).find((p) => p.name === 'Dual');
  assert.ok(dual, 'dual-carrier missing from output');
  assert.equal(dual.strength, 26, 'mu must win over the legacy rating field');
  assert.notEqual(dual.strength, 2400);
});

test('mixed-scale #5: 完全unknown {}はMU0(25)の中立strengthで参加できる', () => {
  const roster = [
    { name: 'Unk' },
    { name: 'u1', mu: 27 },
    { name: 'u2', mu: 22 },
    { name: 'u3', mu: 18 },
    { name: 'u4', mu: 14 },
    { name: 'u5', mu: 10 },
  ];
  const result = buildTeams(roster, { teamCount: 2 });
  const unk = result.teams.flatMap((t) => t.players).find((p) => p.name === 'Unk');
  assert.ok(unk, 'unknown participant missing from output');
  assert.equal(unk.strength, RATING_CONFIG.MU0);
  assert.equal(unk.strength, DEFAULT_STRENGTH);
  assert.equal(unk.strength, 25);
});

// ---------------------------------------------------------------------------
// 2) TOURNAMENT quartet
// ---------------------------------------------------------------------------

const legacyLobby = (count) =>
  Array.from({ length: count }, (_, i) => ({
    name: `T${String(i).padStart(2, '0')}`,
    rating: 1100 + ((i * 137) % 800),
    mu: 20 + ((i * 137) % 800) / 100,
  }));

test('tournament #1: 23人のみmode:tournamentは大会モード例外(端数チーム[5,5,5,5,3])', () => {
  assert.throws(() => buildTeams(legacyLobby(23), { mode: 'tournament' }), /大会モード/);
});

test('tournament #2: 23人+明示teamCount:5でも大会モード例外(全サイズ一致強制)', () => {
  assert.throws(
    () =>
      buildTeams(legacyLobby(23), {
        mode: 'tournament',
        teamCount: 5,
        seed: 42,
        timeLimitMs: 300,
      }),
    /大会モード/
  );
});

test('tournament #3: 25人なら[5,5,5,5,5]の5チームで編成される', () => {
  assert.throws(
    () => buildTeams(legacyLobby(10), { mode: 'tournament', teamSize: 6 }),
    /teamSize|大会モード/
  );
  const explicitFive = buildTeams(legacyLobby(10), { mode: 'tournament', teamSize: 5 });
  assert.deepEqual(explicitFive.meta.sizes, [5, 5]);

  const result = buildTeams(legacyLobby(25), {
    mode: 'tournament',
    seed: 42,
    heuristicAttempts: 8,
    timeLimitMs: 800,
  });
  assert.deepEqual(result.meta.sizes, [5, 5, 5, 5, 5]);
  assert.equal(result.teams.length, 5);
  const placed = result.teams.reduce((sum, t) => sum + t.players.length, 0);
  assert.equal(placed, 25);
  for (const team of result.teams) {
    assert.equal(team.players.length, 5);
  }
});

test('tournament #4: generic(無mode)23人+teamCount:5は残数分割を許容し合計23', () => {
  const result = buildTeams(legacyLobby(23), {
    teamCount: 5,
    seed: 7,
    heuristicAttempts: 8,
    timeLimitMs: 800,
  });
  assert.equal(result.teams.length, 5);
  assert.equal(result.meta.sizes.length, 5);
  assert.equal(result.meta.sizes.reduce((sum, s) => sum + s, 0), 23);
  for (const size of result.meta.sizes) {
    assert.ok(size >= 4 && size <= 5, `unexpected chunk size ${size}`);
  }
  assert.equal(
    result.teams.reduce((sum, t) => sum + t.players.length, 0),
    23
  );
});

// ---------------------------------------------------------------------------
// Shared oracle machinery for the [3,3,3] enumerations (tests 3 and 6)
// ---------------------------------------------------------------------------

const ORACLE_MUS = [34, 31, 27, 24, 21, 18, 15, 11, 7];
const ORACLE_SIGMAS = [3, 4, 5, 6, 7, 3.5, 4.5, 5.5, 6.5];
const oracleKeyOf = (i) => `n:p${i}`;

/** All C(9,3)*C(6,3)=1680 ordered triples; caller dedupes to 280 unlabeled ones. */
function* orderedTriples() {
  for (let a1 = 0; a1 < 9; a1 += 1)
    for (let a2 = a1 + 1; a2 < 9; a2 += 1)
      for (let a3 = a2 + 1; a3 < 9; a3 += 1) {
        const rest = [];
        for (let i = 0; i < 9; i += 1) if (i !== a1 && i !== a2 && i !== a3) rest.push(i);
        for (let b1 = 0; b1 < rest.length; b1 += 1)
          for (let b2 = b1 + 1; b2 < rest.length; b2 += 1)
            for (let b3 = b2 + 1; b3 < rest.length; b3 += 1) {
              yield [
                [a1, a2, a3],
                [rest[b1], rest[b2], rest[b3]],
                rest.filter((i) => i !== rest[b1] && i !== rest[b2] && i !== rest[b3]),
              ];
            }
      }
}

/** Dedupe to the 280 unlabeled partitions with true-space parts attached. */
function enumerate333() {
  const seen = new Map();
  let ordered = 0;
  for (const groups of orderedTriples()) {
    ordered += 1;
    const psig = partitionSignature(groups.map((g) => g.map(oracleKeyOf).map((key) => ({ key }))));
    if (seen.has(psig)) continue;
    const ratings = groups.map((g) =>
      g.map((i) => ({ mu: ORACLE_MUS[i], sigma: ORACLE_SIGMAS[i] }))
    );
    let fairness = 0;
    for (let i = 0; i < ratings.length; i += 1)
      for (let j = i + 1; j < ratings.length; j += 1) {
        const dev = Math.abs(pairwisePredictWin(ratings[i], ratings[j]) - 0.5);
        if (dev > fairness) fairness = dev;
      }
    const avgs = groups.map((g) => g.reduce((s, i) => s + ORACLE_MUS[i], 0) / g.length);
    const overall = avgs.reduce((s, v) => s + v, 0) / avgs.length;
    let secondary =
      TEAM_BUILDER_CONFIG.MU_SPREAD_WEIGHT *
      (overall !== 0
        ? (Math.max(...avgs) - Math.min(...avgs)) / Math.abs(overall)
        : Math.max(...avgs) - Math.min(...avgs));
    const aggs = groups.map((g) =>
      Math.sqrt(g.reduce((s, i) => s + ORACLE_SIGMAS[i] ** 2, 0))
    );
    const meanAgg = aggs.reduce((s, v) => s + v, 0) / aggs.length;
    if (meanAgg > 0) {
      secondary +=
        TEAM_BUILDER_CONFIG.UNCERTAINTY_WEIGHT *
        ((Math.max(...aggs) - Math.min(...aggs)) / meanAgg);
    }
    seen.set(psig, { psig, groups, fairness, secondary });
  }
  assert.equal(ordered, 1680, 'ordered triple count drifted');
  return [...seen.values()];
}

const oracleRoster = () =>
  ORACLE_MUS.map((mu, i) => ({ name: `p${i}`, mu, sigma: ORACLE_SIGMAS[i] }));

// ---------------------------------------------------------------------------
// 3) 3-TEAM ORACLE
// ---------------------------------------------------------------------------

test('oracle: n=9 [3,3,3] 全280分割 — buildTeams公平性=列挙最小値(1e-9)、選択=selectWithinFairnessBand判定', () => {
  const rows = enumerate333();
  assert.equal(rows.length, 280);
  rows.sort((a, b) => a.fairness - b.fairness);
  const minF = rows[0].fairness;

  // scenario precondition: unique optimum beyond the selection band
  assert.ok(
    rows[1].fairness - minF > EPS,
    `scenario broken: optimum not unique beyond eps (${rows[1].fairness - minF})`
  );
  const band = rows.filter((r) => r.fairness <= minF + EPS);
  assert.equal(band.length, 1, 'scenario broken: degenerate fairness band');

  // batch verdict over ALL enumerated entries
  const verdict = selectWithinFairnessBand(
    rows.map(({ psig, fairness, secondary }) => ({ psig, fairness, secondary }))
  );
  assert.equal(verdict.psig, rows[0].psig, 'selector must land on the global optimum');

  const r1 = buildTeams(oracleRoster(), { teamCount: 3 });
  assert.equal(r1.meta.optimizer.type, 'exact');
  assert.deepEqual(r1.meta.sizes, [3, 3, 3]);
  const rsig = sigOfResult(r1);

  // chosen fairness === enumerated minimum (TRUE probability space)
  assert.ok(
    Math.abs(r1.meta.scoreParts.fairness - minF) < 1e-9,
    `scoreParts.fairness ${r1.meta.scoreParts.fairness} vs enumerated min ${minF}`
  );
  assert.ok(Math.abs(r1.overall.worstPairDeviation - minF) < 1e-9);
  assert.ok(Math.abs(r1.meta.fairness - minF) < 1e-9);
  // chosen partition === batch selector verdict
  assert.equal(rsig, verdict.psig, 'chosen partition must equal the batch band verdict');
  assert.ok(Math.abs(r1.meta.scoreParts.secondary - verdict.secondary) < 1e-12);

  // determinism
  const r2 = buildTeams(oracleRoster(), { teamCount: 3 });
  assert.equal(sigOfResult(r2), rsig);
  assert.ok(Math.abs(r2.meta.scoreParts.fairness - r1.meta.scoreParts.fairness) < 1e-15);
});

// ---------------------------------------------------------------------------
// 6) EXACT BAND MEMORY under mustSeparate pruning
// ---------------------------------------------------------------------------

test('exact-band-memory: mustSeparate付き[3,3,3]でも決定論とバッチ・オラクル一致が維持される', () => {
  const allRows = enumerate333();
  allRows.sort((a, b) => a.fairness - b.fairness);
  // p2 and p7 sit in DIFFERENT optimal teams ([2,4,6] / [0,5,7]) so the global
  // optimum stays feasible: pruning must not move the minimum.
  const sepPairs = [['p2', 'p7']];
  const sepIndex = (token) => Number(token.slice(1));
  // infeasible iff any single TEAM contains both endpoints of a separation edge
  const feasible = allRows.filter(
    (row) =>
      !row.groups.some((g) =>
        sepPairs.every(([a, b]) => g.includes(sepIndex(a)) && g.includes(sepIndex(b)))
      )
  );
  assert.ok(feasible.length < allRows.length, 'scenario broken: constraint pruned nothing');
  const minAny = allRows[0].fairness;
  const minFeasible = feasible[0].fairness;
  assert.ok(Math.abs(minFeasible - minAny) < 1e-12, 'scenario broken: optimum lost to constraint');
  assert.ok(
    feasible[1].fairness - minFeasible > EPS,
    'scenario broken: feasible optimum not unique beyond eps'
  );
  const verdictFeasible = selectWithinFairnessBand(
    feasible.map(({ psig, fairness, secondary }) => ({ psig, fairness, secondary }))
  );

  const options = { teamCount: 3, constraints: { mustSeparate: sepPairs } };
  const rc1 = buildTeams(oracleRoster(), options);
  const rc2 = buildTeams(oracleRoster(), options);
  assert.equal(rc1.meta.optimizer.type, 'exact');

  // determinism under subtree pruning
  assert.equal(sigOfResult(rc2), sigOfResult(rc1));
  assert.ok(
    Math.abs(rc2.meta.scoreParts.fairness - rc1.meta.scoreParts.fairness) < 1e-15
  );
  assert.ok(
    Math.abs(rc2.meta.scoreParts.secondary - rc1.meta.scoreParts.secondary) < 1e-15
  );

  // batch-oracle equality on the pruned (feasible) space
  const rsig = sigOfResult(rc1);
  assert.equal(rsig, verdictFeasible.psig, 'constrained choice must equal feasible band verdict');
  assert.ok(
    Math.abs(rc1.meta.scoreParts.fairness - minFeasible) < 1e-9,
    `pruned-path fairness ${rc1.meta.scoreParts.fairness} vs feasible min ${minFeasible}`
  );
  assert.ok(
    Math.abs(rc1.meta.scoreParts.secondary - verdictFeasible.secondary) < 1e-12
  );
  // parts.fairness IS the reported probability-space diagnostic
  assert.ok(
    Math.abs(rc1.meta.scoreParts.fairness - rc1.overall.worstPairDeviation) < 1e-12
  );
  // unconstrained optimum survives the constraint untouched
  const runcon = buildTeams(oracleRoster(), { teamCount: 3 });
  assert.equal(sigOfResult(runcon), rsig);
  // and the separation actually holds in the output
  const teamOf = {};
  for (const team of rc1.teams) for (const p of team.players) teamOf[p.name] = team;
  assert.notEqual(teamOf.p2, teamOf.p7, 'p2/p7 must be separated');
});

test('mustSeparate heuristicはgreedy attempt 0失敗後も後続rotationで合法解を探す', () => {
  const players = Array.from({ length: 18 }, (_, index) => ({
    id: index + 1,
    name: `gadget-${index + 1}`,
    mu: 50 - index,
    sigma: 3,
  }));
  const gadgets = [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14, 15, 16, 17, 18]];
  const mustSeparate = [];
  for (const gadget of gadgets) {
    for (const [a, b] of [[0, 4], [0, 5], [1, 4], [1, 5], [2, 3]]) {
      mustSeparate.push([gadget[a], gadget[b]]);
    }
  }
  for (let left = 0; left < gadgets.length; left += 1) {
    for (let right = left + 1; right < gadgets.length; right += 1) {
      for (const a of gadgets[left]) for (const b of gadgets[right]) mustSeparate.push([a, b]);
    }
  }

  const result = buildTeams(players, {
    teamCount: 9,
    teamSize: 2,
    seed: 123,
    heuristicAttempts: 24,
    timeLimitMs: 4000,
    constraints: { mustSeparate },
  });
  assert.equal(result.meta.optimizer.type, 'heuristic');
  assert.ok(result.meta.optimizer.multiStarts > 0);
  assert.equal(result.teams.length, 9);
  assert.ok(result.teams.every((team) => team.players.length === 2));
  const forbidden = new Set(mustSeparate.map(([a, b]) => `${Math.min(a, b)}:${Math.max(a, b)}`));
  for (const team of result.teams) {
    const ids = team.players.map((player) => player.id);
    assert.equal(forbidden.has(`${Math.min(...ids)}:${Math.max(...ids)}`), false);
  }
});

test('heuristic rotationは出力partitionと最終scoreの方向を一致させる', () => {
  const players = Array.from({ length: 20 }, (_, index) => ({
    id: index + 1,
    name: `rotation-${index + 1}`,
    mu: 50 - index,
    sigma: 3,
  }));
  const result = buildTeams(players, {
    teamCount: 4,
    seed: 0,
    heuristicAttempts: 24,
    timeLimitMs: 4000,
  });

  assert.equal(result.meta.optimizer.type, 'heuristic');
  assert.ok(result.meta.optimizer.iterations > 0);
  assert.ok(Math.abs(result.meta.scoreParts.fairness - result.overall.worstPairDeviation) < 1e-12);
  assert.ok(Math.abs(result.meta.fairness - result.overall.worstPairDeviation) < 1e-12);
});

// ---------------------------------------------------------------------------
// 4) SIGNATURE COLLISIONS
// ---------------------------------------------------------------------------

test('signature: "," "|" "%"名前でも衝突せず、区切り混入はエンコードで解消される', () => {
  // comma collapse pair: naive joins would render identically
  const comma1 = partitionSignature([
    [{ key: 'a,b' }, { key: 'c' }],
  ]);
  const comma2 = partitionSignature([
    [{ key: 'a' }, { key: 'b,c' }],
  ]);
  assert.notEqual(comma1, comma2, 'different components must not collapse');
  assert.equal(decodeEscapes(comma1), decodeEscapes(comma2), 'probe targets the real hazard');

  // pipe collapse pair: 1 team vs 2 teams, naive forms identical
  const pipe1 = partitionSignature([[{ key: 'a' }, { key: 'b|c' }]]);
  const pipe2 = partitionSignature([[{ key: 'a' }, { key: 'b' }], [{ key: 'c' }]]);
  assert.notEqual(pipe1, pipe2, 'team-count ambiguity must be resolved');
  assert.equal(decodeEscapes(pipe1), decodeEscapes(pipe2));

  // mandated explicit probe
  const probe = partitionSignature([
    [{ key: 'a,b' }, { key: 'c' }],
    [{ key: 'a' }, { key: 'b,c' }],
  ]);
  assert.equal(probe, [comma1, comma2].sort().join('|'));
  assert.notEqual(probe, 'a,b,c|a,b,c', 'no raw delimiter collapse');
  assert.ok(probe.includes('%'));

  // roster-level: tricky names balance cleanly and their keys stay escaped
  const tricky = [
    { name: 'a,b', mu: 30 },
    { name: 'c|d', mu: 24 },
    { name: 'e%f', mu: 20 },
    { name: 'plain', mu: 14 },
  ];
  const result = buildTeams(tricky, { teamCount: 2 });
  assert.equal(result.teams.length, 2);
  const outNames = result.teams.flatMap((t) => t.players.map((p) => p.name)).sort();
  assert.deepEqual(outNames, ['a,b', 'c|d', 'e%f', 'plain']);
  const rsig = sigOfResult(result);
  assert.ok(rsig.includes('%2C'), `comma name must be escaped: ${rsig}`);
  assert.ok(rsig.includes('%7C'), `pipe name must be escaped: ${rsig}`);
  assert.ok(rsig.includes('%25'), `percent name must be escaped: ${rsig}`);

  // two rosters differing only by such names: differing partitions -> differing signatures
  const left = partitionSignature([
    [{ key: 'x' }, { key: 'a,b' }, { key: 'q' }],
    [{ key: 'y' }, { key: 'z' }, { key: 'w' }],
  ]);
  const right = partitionSignature([
    [{ key: 'x' }, { key: 'a' }, { key: 'b,q' }],
    [{ key: 'y' }, { key: 'z' }, { key: 'w' }],
  ]);
  assert.notEqual(left, right);
});

// ---------------------------------------------------------------------------
// 5) SAME NAME DISTINCT IDS
// ---------------------------------------------------------------------------

test('identity: 同名(Dup/dup)でもidが違えば別プレイヤー。同一キーのみ重複投擲', () => {
  const roster = [
    { id: 1, name: 'Dup', mu: 30 },
    { id: 2, name: 'dup', mu: 20 },
    { id: 3, name: 'o1', mu: 27 },
    { id: 4, name: 'o2', mu: 24 },
    { id: 5, name: 'o3', mu: 17 },
    { id: 6, name: 'o4', mu: 13 },
    { id: 7, name: 'o5', mu: 10 },
    { id: 8, name: 'o6', mu: 8 },
  ];
  const result = buildTeams(roster, { teamCount: 2 });
  const flat = result.teams.flatMap((t) => t.players);
  assert.equal(flat.length, 8, 'both Dup entries must survive into the output');

  const d1 = flat.find((p) => p.id === 1);
  const d2 = flat.find((p) => p.id === 2);
  assert.ok(d1 && d2, 'id=1/id=2 entries missing');
  assert.equal(d1.strength, 30);
  assert.equal(d2.strength, 20);
  assert.equal(d1.key, 'i:1');
  assert.equal(d2.key, 'i:2');
  assert.notEqual(d1.key, d2.key, 'distinct ids must yield distinct stable keys');

  // duplicate detection fires ONLY on identical keys (id-less same name)
  assert.throws(
    () => buildTeams([{ name: 'Dup', mu: 30 }, { name: 'dup', mu: 20 }], { teamCount: 2 }),
    /重複/
  );
});

test('identity: id文字列がname namespaceを横取りしない', () => {
  const result = buildTeams(
    [
      { id: 'n:alice', name: 'ID player', mu: 30 },
      { name: 'Alice', mu: 20 },
    ],
    { teamCount: 2 }
  );
  const keys = result.teams.flatMap((team) => team.players.map((player) => player.key)).sort();
  assert.deepEqual(keys, ['i:n:alice', 'n:alice']);
});

test('入力値: mu/rating/sigmaの明示非有限値・型違いはfallbackせずエラー', () => {
  assert.throws(() => buildTeams([{ name: 'bad', mu: '30' }]), /mu.*有限|数値/);
  assert.throws(() => buildTeams([{ name: 'bad', rating: Number.NaN }]), /rating.*有限|数値/);
  assert.throws(() => buildTeams([{ name: 'bad', mu: 25, sigma: Infinity }]), /sigma.*有限|数値/);
  assert.throws(() => buildTeams([{ name: 'bad', mu: 25, sigma: -1 }]), /sigma.*0以上|数値/);
  assert.doesNotThrow(() => buildTeams([{ name: 'ok', mu: 25, sigma: 0 }]));
});
