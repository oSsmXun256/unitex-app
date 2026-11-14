import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tierIndex,
  isValidRankClass,
  validateRankFields,
  mergeLegacyRating,
  rankScore,
} from '../core/rank-model.js';

test('tierIndexはBeginner=0..Ultra=4、Master/Legend/未知ランクはnull', () => {
  assert.equal(tierIndex('Beginner'), 0);
  assert.equal(tierIndex('Great'), 1);
  assert.equal(tierIndex('Expert'), 2);
  assert.equal(tierIndex('Veteran'), 3);
  assert.equal(tierIndex('Ultra'), 4);
  assert.equal(tierIndex('Master'), null);
  assert.equal(tierIndex('Legend'), null);
  assert.equal(tierIndex('Greatest'), null);
  assert.equal(tierIndex(''), null);
});

test('isValidRankClass: Beginner〜Ultra×クラス1〜5のみtrue', () => {
  for (const rank of ['Beginner', 'Great', 'Expert', 'Veteran', 'Ultra']) {
    for (let cls = 1; cls <= 5; cls += 1) {
      assert.equal(isValidRankClass(rank, cls), true, `${rank}${cls}`);
    }
    assert.equal(isValidRankClass(rank, 0), false, `${rank} class0`);
    assert.equal(isValidRankClass(rank, 6), false, `${rank} class6`);
    assert.equal(isValidRankClass(rank, 3.5), false, `${rank} 非整数`);
  }
  assert.equal(isValidRankClass('Master', 3), false);
  assert.equal(isValidRankClass('Legend', 1), false);
});

test('validateRankFields: 正常系はエラーなし', () => {
  const cases = [
    { rank: 'Ultra', rankClass: 5 },
    { rank: 'Beginner', rankClass: 1 },
    { rank: 'Master', rankPoints: 0 },
    { rank: 'Master', rankPoints: 527 },
    { rank: 'Master', rankPoints: 999 },
    { rank: 'Legend', rankPoints: 1000 },
    { rank: 'Legend', rankPoints: 3004 },
  ];
  for (const fields of cases) {
    const result = validateRankFields(fields);
    assert.deepEqual(result.errors, [], JSON.stringify(fields));
  }
});

test('validateRankFields: 不整合はエラーとして報告され自動修正されない', () => {
  const fieldsOf = (r) => r.errors.map((e) => e.field);
  assert.ok(fieldsOf(validateRankFields({ rank: 'Master', rankPoints: 3004 })).includes('rank_points'));
  assert.ok(fieldsOf(validateRankFields({ rank: 'Legend', rankPoints: 527 })).includes('rank_points'));
  assert.ok(fieldsOf(validateRankFields({ rank: 'Ultra', rankPoints: 120 })).includes('rank_points'));
  assert.ok(fieldsOf(validateRankFields({ rank: 'Master', rankClass: 3 })).includes('rank_class'));
  const noRank = validateRankFields({ rankClass: 3 });
  assert.ok(fieldsOf(noRank).includes('rank_class'));
  // エラー時でも補正値を返さない(返り値には errors のみ)
  const conflicted = validateRankFields({ rank: 'Legend', rankPoints: 527 });
  assert.equal(conflicted.value, undefined);
});

test('validateRankFields: 境界外のMPはモデルレベルでエラー', () => {
  assert.ok(validateRankFields({ rank: 'Master', rankPoints: -1 }).errors.length > 0);
  assert.ok(validateRankFields({ rank: 'Legend', rankPoints: 999 }).errors.length > 0);
  assert.ok(validateRankFields({ rank: 'Master', rankPoints: 10000 }).errors.length > 0);
});

test('mergeLegacyRating: 等値/不整合/片側/両方null', () => {
  assert.deepEqual(mergeLegacyRating({ rating: 500, rankPoints: 500 }), { value: 500, conflict: false });
  assert.deepEqual(mergeLegacyRating({ rating: 400, rankPoints: 500 }), { value: null, conflict: true });
  assert.deepEqual(mergeLegacyRating({ rating: 700 }), { value: 700, conflict: false });
  assert.deepEqual(mergeLegacyRating({ rankPoints: 300 }), { value: 300, conflict: false });
  assert.deepEqual(mergeLegacyRating({}), { value: null, conflict: false });
  assert.deepEqual(mergeLegacyRating({ rating: null, rankPoints: null }), { value: null, conflict: false });
});

test('rankScoreは指定シーケンスに厳密一致し単調増加する', () => {
  const seq = [
    ['BeginnerC5', rankScore('Beginner', 5, null), 0],
    ['BeginnerC1', rankScore('Beginner', 1, null), 4],
    ['GreatC5', rankScore('Great', 5, null), 5],
    ['GreatC1', rankScore('Great', 1, null), 9],
    ['ExpertC5', rankScore('Expert', 5, null), 10],
    ['ExpertC1', rankScore('Expert', 1, null), 14],
    ['VeteranC5', rankScore('Veteran', 5, null), 15],
    ['VeteranC1', rankScore('Veteran', 1, null), 19],
    ['UltraC5', rankScore('Ultra', 5, null), 20],
    ['UltraC1', rankScore('Ultra', 1, null), 24],
    ['Master0', rankScore('Master', null, 0), 25],
    ['Master527', rankScore('Master', null, 527), 25 + (527 / 1000) * 5],
    ['Master999', rankScore('Master', null, 999), 25 + (999 / 1000) * 5],
    ['Legend1000', rankScore('Legend', null, 1000), 30],
    ['Legend3004', rankScore('Legend', null, 3004), 30 + 2 * Math.log2(1 + (3004 - 1000) / 500)],
    ['LegendHigh', rankScore('Legend', null, 1000000000), 30 + 2 * Math.log2(1 + (1000000000 - 1000) / 500)],
  ];
  for (const [label, actual, expected] of seq) {
    assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} vs ${expected}`);
  }
  for (let i = 1; i < seq.length; i += 1) {
    assert.ok(seq[i][1] > seq[i - 1][1], `${seq[i][0]} <= ${seq[i - 1][0]}`);
  }
  assert.ok(rankScore('Master', null, 999) < 30);
  assert.ok(Math.abs(rankScore('Legend', null, 3004) - 34.65) < 0.01);
  assert.ok(rankScore('Legend', null, 1000000000) > rankScore('Legend', null, 99999));
});

test('rankScore: クラス未指定は中間progress、未知ランクはnull', () => {
  assert.equal(rankScore('Expert', null, null), 12);
  assert.equal(rankScore('Ultra', undefined, undefined), 22);
  assert.equal(rankScore('Unknown', 1, null), null);
  assert.equal(rankScore('', 1, null), null);
});
