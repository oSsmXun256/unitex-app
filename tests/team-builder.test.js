import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STRENGTH,
  buildTeams,
  estimatePartitionCount,
  pairwisePredictWin,
  partitionSignature,
  resolveTeamSizes,
} from '../core/team-builder.js';
import { RATING_CONFIG } from '../core/rating.js';

function players(count, start = 1000, step = 50) {
  return Array.from({ length: count }, (_, i) => ({
    name: `P${String(i).padStart(2, '0')}`,
    mu: start + i * step,
  }));
}

// v2 objective の全列挙オラクル: サイズ構成 sizes の全分割（同一サイズのチームは
// 入れ替え可能なので各チームの先頭インデックスを昇順に制限）について
// objective = worstPairDeviation（全チームペアの |P(i が j に勝つ) - 0.5| の最大値）
// を評価し、その最小値を返す。
function worstPairDeviationOf(groups, ratings) {
  const sigma = RATING_CONFIG.SIGMA0;
  const teams = groups.map((group) => group.map((i) => ({ mu: ratings[i], sigma })));
  let worst = 0;
  for (let i = 0; i < teams.length; i += 1) {
    for (let j = i + 1; j < teams.length; j += 1) {
      const dev = Math.abs(pairwisePredictWin(teams[i], teams[j]) - 0.5);
      if (dev > worst) worst = dev;
    }
  }
  return worst;
}

function oracleWorstPairDeviation(roster, sizes) {
  const ratings = roster.map((p) => p.mu);
  const teamCount = sizes.length;
  const used = new Array(ratings.length).fill(false);
  const groups = Array.from({ length: teamCount }, () => []);
  let best = Infinity;
  function recurse(teamIndex) {
    if (teamIndex === teamCount) {
      const dev = worstPairDeviationOf(groups, ratings);
      if (dev < best) best = dev;
      return;
    }
    const lowerBound =
      teamIndex > 0 && sizes[teamIndex] === sizes[teamIndex - 1]
        ? groups[teamIndex - 1][0] + 1
        : 0;
    const available = [];
    for (let i = lowerBound; i < ratings.length; i += 1) {
      if (!used[i]) available.push(i);
    }
    function choose(start, remaining) {
      if (remaining === 0) {
        recurse(teamIndex + 1);
        return;
      }
      for (let a = start; a <= available.length - remaining; a += 1) {
        const index = available[a];
        used[index] = true;
        groups[teamIndex].push(index);
        choose(a + 1, remaining - 1);
        groups[teamIndex].pop();
        used[index] = false;
      }
    }
    choose(0, sizes[teamIndex]);
  }
  recurse(0);
  return best;
}

test('10人 -> 5人x2(厳密解、126分割)', () => {
  const result = buildTeams(players(10));
  assert.deepEqual(result.meta.sizes, [5, 5]);
  assert.equal(result.meta.method, 'exact');
  assert.equal(result.meta.partitionEstimate, 126);
});

test('12人 -> 6人x2', () => {
  const result = buildTeams(players(12));
  assert.deepEqual(result.meta.sizes.sort((a, b) => b - a), [6, 6]);
});

test('15人 -> 5人x3', () => {
  const result = buildTeams(players(15));
  assert.deepEqual(result.meta.sizes.sort().reverse(), [5, 5, 5]);
});

test('20人 -> 5人x4(近似探索)', () => {
  const result = buildTeams(players(20));
  assert.deepEqual(result.meta.sizes.sort().reverse(), [5, 5, 5, 5]);
  assert.equal(result.meta.method, 'heuristic');
});

test('全員同レートでも全員がちょうど1回割り当てられる', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({ name: `E${i}`, mu: 1000 }));
  const result = buildTeams(roster);
  const flat = result.teams.flatMap((team) => team.players.map((p) => p.name));
  assert.equal(new Set(flat).size, 10);
  assert.equal(result.balanceDifferencePercent, 0);
});

test('強者・弱者混在でもペア勝率の公平性が担保される', () => {
  const roster = [
    { name: 'S1', mu: 2200 },
    { name: 'S2', mu: 2000 },
    { name: 'S3', mu: 1800 },
    { name: 'S4', mu: 1700 },
    { name: 'S5', mu: 1600 },
    { name: 'M1', mu: 1400 },
    { name: 'W1', mu: 1200 },
    { name: 'W2', mu: 1000 },
    { name: 'W3', mu: 900 },
    { name: 'W4', mu: 800 },
  ];
  const result = buildTeams(roster);
  assert.deepEqual(result.meta.sizes, [5, 5]);
  assert.equal(result.meta.method, 'exact');
  // 各チーム合計が7300ずつになる完全公平な分割が存在するため、最悪ペア偏差は
  // 実際には0になる（v2は合計強度ベースの predictWin 公平性を主目的とする）。
  // < 0.15 はその達成を保証する上限ピン。
  assert.ok(
    result.overall.worstPairDeviation < 0.15,
    `worstPairDeviation too big: ${result.overall.worstPairDeviation}`
  );
  for (const team of result.teams) {
    assert.ok(team.players.length > 0, `team ${team.name} is empty`);
    const hasStrong = team.players.some((p) => p.strength >= 1600);
    const hasWeak = team.players.some((p) => p.strength <= 1400);
    assert.ok(
      hasStrong && hasWeak,
      `team ${team.name} is not mixed: ${team.players.map((p) => p.strength).join(',')}`
    );
  }
});

test('σ混在で同レートなら不確実性が均等に分散される', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `U${String(i).padStart(2, '0')}`,
    mu: 1500,
    sigma: i < 5 ? 8.3 : 2,
    role: null,
  }));
  const withUncertainty = buildTeams(roster, { balanceUncertainty: true });
  assert.deepEqual(withUncertainty.meta.sizes, [5, 5]);
  const bigSigmaCounts = withUncertainty.teams.map(
    (team) => team.players.filter((p) => p.sigma > 5).length
  );
  assert.ok(
    Math.max(...bigSigmaCounts) - Math.min(...bigSigmaCounts) <= 1,
    `big-sigma split uneven: ${bigSigmaCounts.join('/')}`
  );

  const withoutUncertainty = buildTeams(roster, { balanceUncertainty: false });
  assert.deepEqual(withoutUncertainty.meta.sizes, [5, 5]);
  const flat = withoutUncertainty.teams.flatMap((team) => team.players.map((p) => p.name));
  assert.equal(new Set(flat).size, 10);
});

test('ロールバランス: Defenderの偏りが考慮される', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `R${i}`,
    mu: 1000 + (i % 5) * 100,
    role: i < 2 ? 'Defender' : 'Attacker',
  }));
  const balanced = buildTeams(roster, { balanceRoles: true });
  for (const team of balanced.teams) {
    const defenders = team.players.filter((p) => p.role === 'Defender').length;
    assert.ok(defenders >= 1, `team ${team.name} has no defender`);
  }
});

test('人数不足でエラー', () => {
  assert.throws(() => buildTeams([{ name: 'A' }], { teamCount: 2 }), /teamCount/);
});

test('無効なteamCount/teamSizeでエラー', () => {
  assert.throws(() => buildTeams(players(10), { teamCount: 0 }), /teamCount/);
  assert.throws(() => buildTeams(players(10), { teamCount: 1.5 }), /teamCount/);
  assert.throws(() => buildTeams(players(10), { teamSize: -1 }), /teamSize/);
});

test('割り切れない人数: teamSize指定時は余りチームを作る', () => {
  assert.deepEqual(resolveTeamSizes(23, { teamSize: 5 }), [5, 5, 5, 5, 3]);
  assert.deepEqual(resolveTeamSizes(18, { teamSize: 5 }), [5, 5, 5, 3]);
});

test('割り切れない人数: teamCount指定時は均等割り', () => {
  assert.deepEqual(resolveTeamSizes(10, { teamCount: 3 }), [4, 3, 3]);
});

test('teamSize超過でエラー', () => {
  assert.throws(() => buildTeams(players(6), { teamCount: 2, teamSize: 2 }), /teamSize/);
});

test('重複名でエラー', () => {
  assert.throws(() => buildTeams([{ name: 'A' }, { name: 'a' }, ...players(8)]), /重複/);
});

test('rating/mu未指定は既定strengthで動く', () => {
  const result = buildTeams(Array.from({ length: 4 }, (_, i) => ({ name: `N${i}` })), {
    teamCount: 2,
  });
  assert.ok(result.teams.every((team) => team.players.every((p) => p.strength === DEFAULT_STRENGTH)));
});

test('大人数(40人)でも実用的な時間で完了する', () => {
  const startedAt = performance.now();
  const result = buildTeams(players(40, 800, 40));
  const elapsed = performance.now() - startedAt;
  assert.deepEqual(
    result.meta.sizes.sort((a, b) => b - a),
    [5, 5, 5, 5, 5, 5, 5, 5]
  );
  assert.ok(elapsed < 5000, `too slow: ${elapsed}ms`);
});

test('同一入力+同一seedなら決定論的', () => {
  const a = buildTeams(players(20), { seed: 7 });
  const b = buildTeams(players(20), { seed: 7 });
  assert.deepEqual(a.teams.map((t) => t.players.map((p) => p.name)), b.teams.map((t) => t.players.map((p) => p.name)));
});

test('estimatePartitionCount: 5v5は126', () => {
  assert.equal(estimatePartitionCount([5, 5]), 126);
  assert.equal(estimatePartitionCount([6, 6]), 462);
});

test('混合サイズ[3,2]: 厳密解は公平性全列挙オラクルと一致する', () => {
  // 900+1000+1100 = 1400+1600 = 3000 となる完全公平な [3,2] 分割が存在する構成。
  // (レート差が大きいと predictWin の CDF が飽和し全分割が偏差0.5になるため、
  //  オラクルが非退化になるよう最適解で偏差0を達成できるレートにしてある)
  const roster = [
    { name: 'M1', mu: 900 },
    { name: 'M2', mu: 1000 },
    { name: 'M3', mu: 1100 },
    { name: 'M4', mu: 1400 },
    { name: 'M5', mu: 1600 },
  ];
  const sizes = resolveTeamSizes(5, { teamCount: 2 });
  assert.deepEqual(sizes, [3, 2]);
  const oracle = oracleWorstPairDeviation(roster, sizes);
  assert.ok(oracle < 0.4, `oracle is saturated/degenerate: ${oracle}`);
  const result = buildTeams(roster, {
    teamCount: 2,
    balanceRating: false,
    balanceUncertainty: false,
    balanceRoles: false,
  });
  assert.equal(result.meta.method, 'exact');
  assert.ok(
    Math.abs(result.overall.worstPairDeviation - oracle) < 1e-9,
    `achieved=${result.overall.worstPairDeviation} oracle=${oracle}`
  );
});

test('混合サイズ[4,3,3]: 厳密解は公平性全列挙オラクルと一致する', () => {
  // 500+700+850+950 = 900+1000+1100 = 800+1050+1150 = 3000 となる完全公平な
  // [4,3,3] 分割が存在する構成(オラクル非退化の理由は[3,2]のテスト参照)。
  const ratingTable = [500, 700, 800, 850, 900, 950, 1000, 1050, 1100, 1150];
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `P${String(i).padStart(2, '0')}`,
    mu: ratingTable[i],
  }));
  const sizes = resolveTeamSizes(10, { teamCount: 3 });
  assert.deepEqual(sizes, [4, 3, 3]);
  const oracle = oracleWorstPairDeviation(roster, sizes);
  assert.ok(oracle < 0.4, `oracle is saturated/degenerate: ${oracle}`);
  const result = buildTeams(roster, {
    teamCount: 3,
    balanceRating: false,
    balanceUncertainty: false,
    balanceRoles: false,
  });
  assert.equal(result.meta.method, 'exact');
  assert.ok(
    Math.abs(result.overall.worstPairDeviation - oracle) < 1e-9,
    `achieved=${result.overall.worstPairDeviation} oracle=${oracle}`
  );
});

test('同一サイズでは対称性除去が効いたまま(evaluated=126)', () => {
  const result = buildTeams(players(10));
  assert.equal(result.meta.method, 'exact');
  assert.equal(result.meta.evaluated, 126);
});

test('excludePartitions: 直前の最良編成を除外すると別の編成が返る', () => {
  const makeRoster = () =>
    Array.from({ length: 10 }, (_, i) => ({
      name: `P${String(i).padStart(2, '0')}`,
      mu: 1000,
    }));
  // buildTeams の出力プレイヤーには安定識別子 key('i:'id/'n:'名前派生)が漏洩するので
  // それをそのまま使う(旧の裸小文字名復元はv2キー空間と食い違うため不正解になる)
  const signatureOf = (result) =>
    partitionSignature(result.teams.map((team) => team.players.map((p) => ({ key: p.key }))));
  const first = buildTeams(makeRoster());
  const firstSignature = signatureOf(first);
  const rerolled = buildTeams(makeRoster(), { excludePartitions: [firstSignature] });
  assert.equal(rerolled.meta.method, 'exact');
  assert.notEqual(signatureOf(rerolled), firstSignature);
});

test('computeQuality: 真のmu/sigmaを使用し均衡マッチは高品質になる', () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({
    name: `Q${String(i).padStart(2, '0')}`,
    mu: i % 2 === 0 ? 24.5 : 25.5,
    sigma: 4,
    displayRate: 1500 + i,
  }));
  const result = buildTeams(roster, { computeQuality: true, teamCount: 2 });
  assert.deepEqual(result.meta.sizes, [5, 5]);
  assert.ok(result.quality > 0.85, `quality too low: ${result.quality}`);
});

test('computeQuality: 実力差が極端なマッチは低品質になる', () => {
  const roster = [
    ...Array.from({ length: 5 }, (_, i) => ({
      name: `Strong${i}`,
      mu: 40,
      sigma: 3,
      displayRate: 2400 + i,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      name: `Weak${i}`,
      mu: 15,
      sigma: 3,
      displayRate: 1200 + i,
    })),
  ];
  const result = buildTeams(roster, { computeQuality: true, teamCount: 2 });
  assert.ok(result.quality < 0.2, `quality too high: ${result.quality}`);
});
