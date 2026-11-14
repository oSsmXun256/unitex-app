import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import {
  currentRating,
  decideResolution,
  ensureRating,
  getDisplayProfile,
  linkDiscordUser,
  registerEntry,
  saveRating,
  searchPlayersByName,
} from '../core/player-service.js';
import {
  computeInitialRating,
  INITIAL_RATING_CONFIG,
  rankMu,
} from '../core/initial-rating.js';
import { rankScore } from '../core/rank-model.js';
import { RATING_CONFIG } from '../core/rating.js';
import { findPlayerCandidates, getActiveSeason } from '../core/external-stats.js';

function makeDb() {
  return openDatabase(':memory:');
}

const EPSILON = 1e-9;

function assertSeededMu(entry, expectedMu, label) {
  const result = computeInitialRating(entry);
  assert.ok(
    Math.abs(result.mu - expectedMu) < EPSILON,
    `${label}: mu=${result.mu} expected≈${expectedMu}`
  );
  return result;
}

test('初期レート(v2): rankScore→μ変換とMaster/Legend MP補間', () => {
  // v2式: μ = 17 + 0.55 × rankScore(rank, class, points)。期待値はwinRate null(補正0)。
  // Beginner クラス5 = スコア0(スケール最下端) → BASE_MUそのもの。
  const beginnerFloor = assertSeededMu(
    { rank: 'Beginner', rankClass: 5 },
    17,
    'Beginner class5'
  );
  assert.equal(beginnerFloor.mu, INITIAL_RATING_CONFIG.BASE_MU);

  // クラス未指定は昇格中間点(Class3 = progress2)扱い: Beginner→スコア2、Ultra→スコア22。
  assertSeededMu({ rank: 'Beginner' }, 18.1, 'Beginner no-class midpoint');
  assertSeededMu({ rank: 'Ultra' }, 29.1, 'Ultra no-class midpoint');

  // Ultra クラス1 = クラス帯最上端(スコア24)。
  const ultraTop = assertSeededMu({ rank: 'Ultra', rankClass: 1 }, 30.2, 'Ultra class1');
  assert.equal(ultraTop.mu, rankMu(rankScore('Ultra', 1, null)));

  // Master MP補間: スコア = 25 + MP/1000×5。
  assertSeededMu({ rank: 'Master', rankPoints: 527 }, 32.19925, 'Master MP527');
  assertSeededMu({ rank: 'Master', rankPoints: 0 }, 30.75, 'Master MP0');

  // 旧フィールド rating は rank_points 未指定ならMPエイリアスとして同一視される。
  const legacyAlias = computeInitialRating({ rank: 'Master', rating: 999 });
  const modern = computeInitialRating({ rank: 'Master', rankPoints: 999 });
  assert.ok(Math.abs(legacyAlias.mu - modern.mu) < EPSILON);
  assertSeededMu({ rank: 'Master', rankPoints: 999 }, 33.49725, 'Master MP999');

  // Legend: スコア = 30 + 2·log2(1+(MP-1000)/500)。MP3004 → スコア34.648… → μ≈36.057。
  const legend = assertSeededMu(
    { rank: 'Legend', rankPoints: 3004 },
    rankMu(rankScore('Legend', null, 3004)),
    'Legend MP3004'
  );
  assert.ok(Math.abs(legend.mu - 36.057) < 5e-4, `Legend mu regression: ${legend.mu}`);

  // 登録フロー側(v2バリデーション): Masterへの旧style rating単体はレガシーエイリアスとして有効。
  assert.equal(validateEntry({ name: 'AliasProbe', rank: 'Master', rating: 999 }).ok, true);
  // 一方、rating と rank_points の数値不一致の併記はコンフリクトエラー(ok=false)。
  const conflict = validateEntry({
    name: 'ConflictProbe',
    rank: 'Master',
    rating: 1600,
    rank_points: 500,
  });
  assert.equal(conflict.ok, false);
  assert.ok(
    conflict.errors.some((e) => e.field === 'rating' && e.message.includes('不一致')),
    JSON.stringify(conflict.errors)
  );

  for (const result of [beginnerFloor, ultraTop, legend, legacyAlias]) {
    assert.ok(
      Math.abs(result.sigma - RATING_CONFIG.SIGMA0) < EPSILON,
      'sigma must stay default'
    );
    assert.ok(result.rationale.length > 0);
  }
});

test('UNITEランク=実力ではない: capなしLegendでもσは既定のまま', () => {
  const result = computeInitialRating({ rank: 'Legend', rankPoints: 99999 });
  assert.equal(result.mu, 17 + 0.55 * rankScore('Legend', null, 99999));
  assert.ok(Math.abs(result.sigma - RATING_CONFIG.SIGMA0) < EPSILON);
});

test('ランク不明の方針: 中立priorとして基礎μ=MU0', () => {
  // 未認識ランクは一律の中立prior(RATING_CONFIG.MU0)を基礎μとする。決定事項をrationaleに文書化。
  const result = computeInitialRating({});
  assert.ok(Math.abs(result.mu - RATING_CONFIG.MU0) < EPSILON);
  assert.ok(
    result.rationale.some((line) => /中立|MU0/.test(line)),
    'rationale must mention the neutral-prior/MU0 decision'
  );
});

test('候補検索: Discord ID > UID > 完全名 > 部分名 の順で統合される', () => {
  const db = makeDb();
  const player = registerEntry(db, validateEntry({ name: 'FindMe', uid: '#UID01' }), { action: 'create' }, {});
  linkDiscordUser(db, player.player.id, '111111111111111111');

  const byDiscord = findPlayerCandidates(db, { discordUserId: '111111111111111111', name: 'Wrong' });
  assert.equal(byDiscord.length, 1);
  assert.ok(byDiscord[0].matchTypes.includes('discord-id'));

  const byUid = findPlayerCandidates(db, { uid: '#UID01' });
  assert.equal(byUid[0].id, player.player.id);

  const byName = findPlayerCandidates(db, { name: 'findme' });
  assert.ok(byName.some((c) => c.matchTypes.includes('exact-name')));

  const fuzzy = findPlayerCandidates(db, { name: 'Find' });
  assert.ok(fuzzy.some((c) => c.matchTypes.includes('fuzzy-name')));
});

test('UNITE名変更を考慮した更新(名前が変わってもIDで同一視)', () => {
  const db = makeDb();
  const first = registerEntry(
    db,
    validateEntry({ name: 'OldName', discord_user_id: '222222222222222222', rating: 1400 }),
    { action: 'create' },
    {}
  );
  // 名前を変えて再OCR -> Discord ID一致で同一プレイヤーと判定
  const candidates = findPlayerCandidates(db, { name: 'NewName', discordUserId: '222222222222222222' });
  const decision = decideResolution(candidates);
  assert.equal(decision.action, 'update');
  registerEntry(
    db,
    validateEntry({ name: 'NewName', rating: 1500 }),
    decision,
    { source: 'ocr' }
  );
  const profile = getDisplayProfile(db, first.player.id);
  assert.equal(profile.identity.uniteName, 'NewName');
  assert.equal(externalStatsHistorySafe(db, profile.identity.id), 2);
});

function externalStatsHistorySafe(db, id) {
  return (
    db.prepare('SELECT COUNT(*) AS c FROM external_stats WHERE player_id = ?').get(id).c
  );
}

test('getDisplayProfile: 未登録スタッツでもレート表示が成立する', () => {
  const db = makeDb();
  const player = registerEntry(db, validateEntry({ name: 'NoStats' }), { action: 'create' }, {});
  const profile = getDisplayProfile(db, player.player.id);
  assert.equal(profile.externalStats, null);
  assert.equal(typeof profile.unitexRating.displayRate, 'number');
  assert.equal(profile.unitexRating.confidence, 'Low');
});

test('シーズン管理の土台: 既定シーズンが自動作成されstatsに記録される', () => {
  const db = makeDb();
  const season = getActiveSeason(db);
  assert.equal(season.name, 'Default');
  assert.equal(season.is_active, 1);
  const player = registerEntry(db, validateEntry({ name: 'Seasoned', rating: 900 }), { action: 'create' }, {});
  const row = db
    .prepare('SELECT season_id FROM external_stats WHERE player_id = ?')
    .get(player.player.id);
  assert.equal(row.season_id, season.id);
});

test('searchPlayersByName: 大文字小文字を無視した部分一致', () => {
  const db = makeDb();
  registerEntry(db, validateEntry({ name: 'AlphaOne' }), { action: 'create' }, {});
  const found = searchPlayersByName(db, 'alpha');
  assert.equal(found.length, 1);
});

test('既存プレイヤーは再シードされない(§34): update解決でもレート不変', () => {
  const db = makeDb();
  // 初回登録: Ultra クラス1 → 初期μ=30.2でシードされる。
  const created = registerEntry(
    db,
    validateEntry({
      name: 'SteadyEddy',
      discord_user_id: '333333333333333333',
      rank: 'Ultra',
      rank_class: 1,
    }),
    { action: 'create' },
    {}
  );
  const seeded = currentRating(db, created.player.id);
  assert.ok(Math.abs(seeded.mu - 30.2) < EPSILON);
  assert.equal(seeded.games, 0);

  // 実戦が進み、レートが更新済みの状態を作る。
  saveRating(db, created.player.id, { mu: 31.4, sigma: RATING_CONFIG.SIGMA0 }, 3);

  // 新しい外部スタッツで再OCR → Discord ID一致でupdate解決される。
  const candidates = findPlayerCandidates(db, {
    discordUserId: '333333333333333333',
    name: 'SteadyEddy',
  });
  const decision = decideResolution(candidates);
  assert.equal(decision.action, 'update');
  registerEntry(
    db,
    validateEntry({
      name: 'SteadyEddy',
      discord_user_id: '333333333333333333',
      rank: 'Legend',
      rank_points: 3004,
    }),
    decision,
    { source: 'ocr' }
  );

  // 外部スタッツは新規観測として記録されるが、μ/gamesは初期化されない。
  const after = currentRating(db, created.player.id);
  assert.notEqual(after.id, seeded.id);
  assert.ok(Math.abs(after.mu - 31.4) < EPSILON, `mu must stay 31.4, got ${after.mu}`);
  assert.equal(after.games, 3);
});
