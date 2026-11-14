import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIMITS,
  levenshtein,
  parseNumeric,
  validateBatch,
  validateEntry,
} from '../core/validation.js';
import { splitCsvLine, parseCsvEntries, parseJsonEntries } from '../core/import-parser.js';

test('levenshtein基本', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('abc', 'abc'), 0);
});

test('parseNumeric: OCR数値混在の自動修正', () => {
  const fixed = parseNumeric('I700');
  assert.equal(fixed.value, 1700);
  assert.equal(fixed.modified, true);

  const comma = parseNumeric('3,210');
  assert.deepEqual({ value: comma.value, modified: comma.modified }, { value: 3210, modified: true });

  const percent = parseNumeric('54.3%');
  assert.deepEqual(
    { value: percent.value, hadPercent: percent.hadPercent },
    { value: 54.3, hadPercent: true }
  );

  const plain = parseNumeric(1700);
  assert.deepEqual({ value: plain.value, modified: plain.modified }, { value: 1700, modified: false });
});

test('validateEntry: 正常データ', () => {
  const result = validateEntry({
    name: 'PlayerA',
    rank: 'Legend',
    rating: 1700,
    win_rate: 54.3,
    battles: 3210,
    role: 'Attacker',
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.rank, 'Legend');
  assert.equal(result.data.role, 'Attacker');
  assert.deepEqual([result.errors, result.warnings], [[], []]);
});

test('validateEntry: Rank誤記は警告付きで自動修正', () => {
  // Legend単体は新仕様でMP必須のため、最小の有効サブフィールドを付与
  const result = validateEntry({ name: 'A', rank: 'Legemd', rank_points: 1700 });
  assert.equal(result.ok, true);
  assert.equal(result.data.rank, 'Legend');
  assert.ok(result.warnings.some((w) => w.field === 'rank' && w.from === 'Legemd'));
});

test('validateEntry: 不明なRankはエラー(勝手に直さない)', () => {
  const result = validateEntry({ name: 'A', rank: 'Challenger' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.field === 'rank'));
});

test('validateEntry: OCR誤認識Rating(I700)は修正+警告', () => {
  const result = validateEntry({ name: 'A', rating: 'I700' });
  assert.equal(result.data.rating, 1700);
  assert.ok(result.warnings.some((w) => w.field === 'rating'));
});

test('validateEntry: WinRate 543は範囲外エラー+54.3提案(非適用)', () => {
  const result = validateEntry({ name: 'A', win_rate: 543 });
  assert.equal(result.ok, false);
  assert.equal(result.data.winRate, null);
  const suggestion = result.suggestions.find((s) => s.field === 'winRate');
  assert.ok(suggestion, 'should suggest decimal fix');
  assert.equal(suggestion.value, 54.3);
});

test('validateEntry: WinRate小数形式は提案のみ', () => {
  const result = validateEntry({ name: 'A', win_rate: 0.543 });
  assert.equal(result.ok, true); // 0-100の範囲内なので成立はする
  assert.ok(result.suggestions.some((s) => s.field === 'winRate' && s.value === 54.3));
});

test('validateEntry: 空欄とスタッツ欠落', () => {
  const empty = validateEntry({});
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.some((e) => e.field === 'name'));

  const nameOnly = validateEntry({ name: 'OnlyName' });
  assert.equal(nameOnly.ok, true);
  assert.ok(nameOnly.warnings.some((w) => w.field === 'stats'));
});

test('validateEntry: 不正なBattles/Rating範囲', () => {
  const huge = validateEntry({ name: 'A', battles: LIMITS.BATTLES_MAX + 1 });
  assert.ok(huge.errors.some((e) => e.field === 'battles'));

  const negative = validateEntry({ name: 'A', rating: -5 });
  assert.ok(negative.errors.some((e) => e.field === 'rating'));

  const bigWarned = validateEntry({ name: 'A', rating: 999999 });
  assert.equal(bigWarned.ok, true);
  assert.ok(bigWarned.warnings.some((w) => w.field === 'rating'));
});

test('validateEntry: Discord ID検証', () => {
  const ok = validateEntry({ name: 'A', discord_user_id: '<@123456789012345678>' });
  assert.equal(ok.data.discordUserId, '123456789012345678');

  const ng = validateEntry({ name: 'A', discordUserId: 'abc' });
  assert.ok(ng.errors.some((e) => e.field === 'discordUserId'));
});

test('validateEntry: UID検証(不正拒否・正規化・欠損はnull)', () => {
  const malformed = validateEntry({ name: 'A', uid: 'BAD-!' });
  assert.equal(malformed.ok, false);
  const uidError = malformed.errors.find((e) => e.field === 'uid');
  assert.ok(uidError);
  assert.match(uidError.message, /#＋英数字/);

  const canonicalized = validateEntry({ name: 'A', uid: ' test002 ' });
  assert.equal(canonicalized.ok, true);
  assert.equal(canonicalized.data.uid, '#TEST002');

  const absent = validateEntry({ name: 'OnlyName' });
  assert.equal(absent.data.uid, null);
});

test('validateBatch: バッチ内重複名を検出', () => {
  const { conflicts } = validateBatch([{ name: 'Same' }, { name: 'same' }, { name: 'Other' }]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].indices, [0, 1]);
});

test('validateBatch: 重複判定はcanonicalNameで統一(全角・空白差も検出)', () => {
  const { conflicts } = validateBatch([{ name: 'ＡＢＣ' }, { name: ' abc ' }, { name: 'Other' }]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].indices, [0, 1]);
});

test('CSV: クォート・カンマ・CRLF・BOM対応', () => {
  assert.deepEqual(splitCsvLine('a,"b,c",d'), ['a', 'b,c', 'd']);
  const parsed = parseCsvEntries('\uFEFFname,rank,rating,win_rate,battles\r\nPlayerA,Legend,"1700",54.3,3210\r\nPlayerB,Master,1450,51.8,"1870"');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].rating, '1700');
  assert.equal(parsed.entries[1].battles, '1870');
});

test('CSV: name列必須と未知列の報告', () => {
  const missingName = parseCsvEntries('rank,rating\nMaster,1500');
  assert.ok(missingName.errors.some((e) => /name/.test(e)));

  const unknown = parseCsvEntries('name,level_cap\nA,15');
  assert.ok(unknown.errors.some((e) => /level_cap/.test(e)));
  assert.equal(unknown.entries[0].name, 'A');
});

test('CSV: 拡張スタッツ列のエイリアス', () => {
  const parsed = parseCsvEntries(
    'name,class,mp,peak_class,peak_mp,mvp,wins,losses,mvps,ko,score,streak,losestreak,best_streak,guild,pokemon,win_pct,games\n'
    + 'AliasTest,5,,1,,12.5,10,8,2,30,5000,3,1,5,MyGuild,Pikachu,55.6,18',
    'csv'
  );
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.entries[0], {
    name: 'AliasTest',
    rank_class: '5',
    peak_rank_class: '1',
    mvp_rate: '12.5',
    wins: '10',
    losses: '8',
    mvps: '2',
    knockouts: '30',
    score: '5000',
    streak_current: '3',
    streak_loss: '1',
    streak_best: '5',
    guild: 'MyGuild',
    favorite_pokemon: 'Pikachu',
    win_rate: '55.6',
    battles: '18',
  });
});

test('JSON: 配列/単体/{players}対応', () => {
  const arr = parseJsonEntries('[{"name":"A"},{"name":"B"}]');
  assert.equal(arr.entries.length, 2);
  const single = parseJsonEntries('{"name":"C"}');
  assert.equal(single.entries.length, 1);
  const wrapped = parseJsonEntries('{"players":[{"name":"D"}]}');
  assert.equal(wrapped.entries[0].name, 'D');
  const broken = parseJsonEntries('{oops');
  assert.equal(broken.entries.length, 0);
  assert.ok(broken.errors.length > 0);
});

// ---- v2 (§41 Rank / §39 サマリー突合わせ) ----

test('validateEntry v2: rank_classはBeginner〜Ultraで1〜5のみ有効', () => {
  const ultra = validateEntry({ name: 'A', rank: 'Ultra', rank_class: 5 });
  assert.equal(ultra.ok, true);
  assert.equal(ultra.data.rankClass, 5);

  const zero = validateEntry({ name: 'A', rank: 'Ultra', rank_class: 0 });
  assert.equal(zero.ok, false);
  assert.ok(zero.errors.some((e) => e.field === 'rankClass'));

  const six = validateEntry({ name: 'A', rank: 'Ultra', rank_class: 6 });
  assert.equal(six.ok, false);
  assert.ok(six.errors.some((e) => e.field === 'rankClass'));

  const orphan = validateEntry({ name: 'A', rank_class: 3 });
  assert.equal(orphan.ok, false);
  assert.ok(orphan.errors.some((e) => e.field === 'rank_class'));

  const masterClass = validateEntry({ name: 'A', rank: 'Master', rank_class: 3 });
  assert.equal(masterClass.ok, false);
  assert.ok(masterClass.errors.some((e) => e.field === 'rank_class'));
  assert.equal(masterClass.data.rankClass, null);
});

test('validateEntry v2: rank_pointsはMaster/Legend専用', () => {
  for (const mp of [0, 527, 999]) {
    const r = validateEntry({ name: 'A', rank: 'Master', rank_points: mp });
    assert.equal(r.ok, true, `Master ${mp}MP は有効であるべき`);
    assert.equal(r.data.rankPoints, mp);
  }

  const masterOver = validateEntry({ name: 'A', rank: 'Master', rank_points: 1000 });
  assert.equal(masterOver.ok, false);
  const masterOverError = masterOver.errors.find((e) => e.field === 'rankPoints');
  assert.ok(masterOverError);
  assert.ok(masterOverError.message.includes('不整合'));

  const negative = validateEntry({ name: 'A', rank: 'Master', rank_points: -1 });
  assert.equal(negative.ok, false);
  assert.ok(negative.errors.some((e) => e.field === 'rankPoints'));

  for (const mp of [1000, 3004]) {
    const r = validateEntry({ name: 'A', rank: 'Legend', rank_points: mp });
    assert.equal(r.ok, true, `Legend ${mp}MP は有効であるべき`);
    assert.equal(r.data.rankPoints, mp);
  }

  const legendUnder = validateEntry({ name: 'A', rank: 'Legend', rank_points: 999 });
  assert.equal(legendUnder.ok, false);
  const legendUnderError = legendUnder.errors.find((e) => e.field === 'rankPoints');
  assert.ok(legendUnderError);
  assert.ok(legendUnderError.message.includes('不整合'));

  const ultraPoints = validateEntry({ name: 'A', rank: 'Ultra', rank_points: 100 });
  assert.equal(ultraPoints.ok, false);
  assert.ok(ultraPoints.errors.some((e) => e.field === 'rankPoints'));
});

test('validateEntry v2: Ultra/Beginnerはrank_class必須(クラス指定なしはエラー)', () => {
  // Ultra: クラス欠落 → エラー
  const ultraMissing = validateEntry({ name: 'A', rank: 'Ultra' });
  assert.equal(ultraMissing.ok, false);
  const ultraError = ultraMissing.errors.find((e) => e.field === 'rankClass');
  assert.ok(ultraError, 'Ultraにはrank_classエラーが必要');
  assert.ok(/クラス指定は必須/.test(ultraError.message));

  // Beginner: クラス欠落 → エラー
  const beginnerMissing = validateEntry({ name: 'A', rank: 'Beginner' });
  assert.equal(beginnerMissing.ok, false);
  const beginnerError = beginnerMissing.errors.find((e) => e.field === 'rankClass');
  assert.ok(beginnerError, 'Beginnerにはrank_classエラーが必要');
  assert.ok(/クラス指定は必須/.test(beginnerError.message));
});

test('validateEntry v2: Master/Legendはrank_points必須(MP指定なしはエラー)', () => {
  // Master: MP欠落 → エラー
  const masterMissing = validateEntry({ name: 'A', rank: 'Master' });
  assert.equal(masterMissing.ok, false);
  const masterError = masterMissing.errors.find((e) => e.field === 'rankPoints');
  assert.ok(masterError, 'MasterにはrankPointsエラーが必要');
  assert.ok(/MP指定は必須/.test(masterError.message));

  // Legend: MP欠落 → エラー
  const legendMissing = validateEntry({ name: 'A', rank: 'Legend' });
  assert.equal(legendMissing.ok, false);
  const legendError = legendMissing.errors.find((e) => e.field === 'rankPoints');
  assert.ok(legendError, 'LegendにはrankPointsエラーが必要');
  assert.ok(/MP指定は必須/.test(legendError.message));
});

test('validateEntry v2: legacy ratingはrankPointsに統合される', () => {
  const legacy = validateEntry({ name: 'A', rank: 'Master', rating: 850 });
  assert.equal(legacy.ok, true);
  assert.deepEqual([legacy.errors, legacy.warnings], [[], []]);
  assert.equal(legacy.data.rating, 850);
  assert.equal(legacy.data.rankPoints, 850);

  const same = validateEntry({ name: 'A', rank: 'Master', rating: 850, rank_points: 850 });
  assert.equal(same.ok, true);
  assert.equal(same.data.rankPoints, 850);

  const conflict = validateEntry({ name: 'A', rank: 'Master', rating: 850, rank_points: 900 });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e) => e.field === 'rating'));
});

test('validateEntry v2: 旧worldのMaster rating(999超え)は設計上拒否', () => {
  const oldWorld = validateEntry({ name: 'A', rank: 'Master', rating: 1500 });
  assert.equal(oldWorld.ok, false);
  assert.ok(oldWorld.errors.length > 0);
});

test('validateEntry v2: wins/losses/battles突合', () => {
  const consistent = validateEntry({ name: 'A', wins: 47, losses: 65, battles: 112 });
  assert.equal(consistent.ok, true);
  assert.deepEqual([consistent.errors, consistent.warnings], [[], []]);

  const mismatch = validateEntry({ name: 'A', wins: 47, losses: 65, battles: 120 });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((e) => e.field === 'battles'));
});

test('validateEntry v2: win_rateとwins/battlesの突合(許容1.5pt)', () => {
  // 実際の勝率: 47/112 = 41.96%
  const withinTolerance = validateEntry({
    name: 'A',
    wins: 47,
    losses: 65,
    battles: 112,
    win_rate: 43,
  });
  assert.equal(withinTolerance.ok, true);

  const beyondTolerance = validateEntry({
    name: 'A',
    wins: 47,
    losses: 65,
    battles: 112,
    win_rate: 45,
  });
  assert.equal(beyondTolerance.ok, false);
  assert.ok(beyondTolerance.errors.some((e) => e.field === 'winRate'));
});

test('validateEntry v2: mvp_rate解析と(0,1]提案', () => {
  const fraction = validateEntry({ name: 'A', mvp_rate: 0.54 });
  assert.equal(fraction.ok, true);
  const suggestion = fraction.suggestions.find((s) => s.field === 'mvpRate');
  assert.ok(suggestion);
  assert.equal(suggestion.value, 54);

  const percent = validateEntry({ name: 'A', mvp_rate: '54%' });
  assert.equal(percent.ok, true);
  assert.equal(percent.data.mvpRate, 54);
  assert.ok(percent.warnings.some((w) => w.field === 'mvpRate'));

  const outOfRange = validateEntry({ name: 'A', mvp_rate: 543 });
  assert.equal(outOfRange.ok, false);
  assert.ok(outOfRange.suggestions.some((s) => s.field === 'mvpRate' && s.value === 54.3));
});

test('validateEntry v2: streak系フィールドの範囲', () => {
  const ok = validateEntry({ name: 'A', streak_current: 5, streak_loss: 2, streak_best: 30 });
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.data.streakCurrent, ok.data.streakLoss, ok.data.streakBest], [5, 2, 30]);

  const overBest = validateEntry({ name: 'A', streak_best: LIMITS.STREAK_MAX + 1 });
  assert.equal(overBest.ok, false);
  assert.ok(overBest.errors.some((e) => e.field === 'streakBest'));

  const negativeCurrent = validateEntry({ name: 'A', streak_current: -1 });
  assert.equal(negativeCurrent.ok, false);
  assert.ok(negativeCurrent.errors.some((e) => e.field === 'streakCurrent'));
});

test('validateEntry v2: score/knockouts/mvpsのOCR解析', () => {
  const r = validateEntry({ name: 'A', score: '98,700', knockouts: 'O7', mvps: 12 });
  assert.equal(r.ok, true);
  assert.equal(r.data.score, 98700);
  assert.equal(r.data.knockouts, 7);
  assert.equal(r.data.mvps, 12);
  assert.ok(r.warnings.some((w) => w.field === 'score'));
  assert.ok(r.warnings.some((w) => w.field === 'knockouts'));
});

test('validateEntry v2: guild/favoritePokemonのサニタイズ', () => {
  const ok = validateEntry({ name: 'A', guild: 'Team Rocket', favorite_pokemon: 'ピカチュウ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.guild, 'Team Rocket');
  assert.equal(ok.data.favoritePokemon, 'ピカチュウ');

  const controlChar = validateEntry({ name: 'A', guild: 'Guild\nX' });
  assert.equal(controlChar.ok, false);
  assert.ok(controlChar.errors.some((e) => e.field === 'guild'));

  const tooLong = validateEntry({
    name: 'A',
    favorite_pokemon: 'あ'.repeat(LIMITS.NAME_MAX + 1),
  });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.errors.some((e) => e.field === 'favoritePokemon'));
});

test('validateEntry v2: スタッツ判定(guildはスタッツではない)', () => {
  const pointsOnly = validateEntry({ name: 'A', rank: 'Master', rank_points: 527 });
  assert.equal(pointsOnly.ok, true);
  assert.ok(!pointsOnly.warnings.some((w) => w.field === 'stats'));

  const guildOnly = validateEntry({ name: 'A', guild: 'Solo Guild' });
  assert.equal(guildOnly.ok, true);
  assert.ok(guildOnly.warnings.some((w) => w.field === 'stats'));
});

test('peak rankは空欄を許し、current以上の完全な組合せだけ受理する', () => {
  const absent = validateEntry({ name: 'A', rank: 'Ultra', rank_class: 3 });
  assert.equal(absent.ok, true);
  assert.equal(absent.data.peakRank, null);

  const higher = validateEntry({
    name: 'A',
    rank: 'Ultra', rank_class: 3,
    peak_rank: 'Legend', peak_rank_points: 3004,
  });
  assert.equal(higher.ok, true, JSON.stringify(higher.errors));
  assert.equal(higher.data.peakRank, 'Legend');
  assert.equal(higher.data.peakRankPoints, 3004);

  for (const invalid of [
    { rank: 'Ultra', rank_class: 3, peak_rank: 'Veteran', peak_rank_class: 1 },
    { rank: 'Ultra', rank_class: 2, peak_rank: 'Ultra', peak_rank_class: 3 },
    { rank: 'Legend', rank_points: 3004, peak_rank: 'Legend', peak_rank_points: 2000 },
    { rank: 'Ultra', rank_class: 3, peak_rank: 'Master' },
    { rank: 'Ultra', rank_class: 3, peak_rank_class: 1 },
  ]) {
    const result = validateEntry({ name: 'A', ...invalid });
    assert.equal(result.ok, false, JSON.stringify(invalid));
    assert.ok(result.errors.some((error) => error.field.startsWith('peakRank')));
  }
});
