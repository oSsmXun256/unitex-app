import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { parseBulkEntries } from '../core/import-parser.js';
import {
  decideResolution,
  ensureRating,
  getDisplayProfile,
  linkDiscordUser,
  registerEntry,
  searchPlayersByName,
} from '../core/player-service.js';
import { buildPreview, registerPlayers } from '../app/routes/api.js';
import { renderImportPage } from '../app/views/pages.js';
import {
  externalStatsHistory,
  findPlayerCandidates,
  latestExternalStats,
  statsDelta,
} from '../core/external-stats.js';

function makeDb() {
  return openDatabase(':memory:');
}

const VALID = (raw) => validateEntry(raw);

test('手入力フォームに最高ランク・最高Class・最高MPを常時表示する', () => {
  const html = renderImportPage();
  const detailsStart = html.indexOf('<details class="advanced-fields">');

  for (const name of ['peak_rank', 'peak_rank_class', 'peak_rank_points']) {
    const field = `name="${name}"`;
    assert.ok(html.indexOf(field) < detailsStart, `${name} should be outside details`);
    assert.equal(html.split(field).length - 1, 1, `${name} should appear once`);
  }
});

test('手入力フォームは現Classを詳細欄に隠さずRank連動属性を持つ', () => {
  const html = renderImportPage();
  const detailsStart = html.indexOf('<details class="advanced-fields">');
  const classField = 'name="rank_class"';
  assert.ok(html.indexOf(classField) < detailsStart, 'rank_class should be outside details');
  for (const attr of ['data-rank-field="class"', 'data-rank-field="mp"', 'data-peak-field="class"', 'data-peak-field="mp"']) {
    assert.ok(html.includes(attr), `${attr} should exist for rank-linked toggling`);
  }
});

test('1人登録 -> プレイヤー作成+初期レート+履歴1件', () => {
  const db = makeDb();
  const result = registerPlayers(db, {
    source: 'manual',
    entries: [{ index: 0, data: { name: 'Solo', rank: 'Master', rank_points: 527 } }],
  });
  assert.equal(result.registered.length, 1);
  assert.equal(result.failed.length, 0);
  const profile = getDisplayProfile(db, result.registered[0].playerId);
  assert.ok(profile.unitexRating.mu > 25); // Master補正
  assert.equal(externalStatsHistory(db, profile.identity.id).length, 1);
});

test('10人一括登録・20人一括登録', () => {
  for (const count of [10, 20]) {
    const db = makeDb();
    const entries = Array.from({ length: count }, (_, i) => ({
      index: i,
      data: {
        name: `Batch${String(i).padStart(2, '0')}`,
        rank: 'Ultra',
        rank_class: (i % 5) + 1,
        battles: 100 + i,
      },
    }));
    const result = registerPlayers(db, { source: 'json-import', entries });
    assert.equal(result.registered.length, count);
    assert.equal(result.failed.length, 0);
  }
});

test('同一UNITE名の再OCRは無条件新規作成しない(confirm-update)', () => {
  const db = makeDb();
  const first = registerPlayers(db, {
    entries: [{ index: 0, data: { name: 'PlayerA', rating: 1400 } }],
  });
  const candidates = findPlayerCandidates(db, { name: 'PlayerA' });
  const decision = decideResolution(candidates);
  assert.equal(decision.action, 'confirm-update');
  assert.equal(decision.playerId, first.registered[0].playerId);

  // 人間が更新を選択した場合: 新規行は作られず履歴が積まれる
  const second = registerPlayers(db, {
    source: 'ocr',
    entries: [
      {
        index: 0,
        data: { name: 'PlayerA', rating: 1610, battles: 2940 },
        resolution: { action: 'update', playerId: first.registered[0].playerId },
      },
    ],
  });
  assert.equal(second.registered[0].created, false);
  const history = externalStatsHistory(db, first.registered[0].playerId);
  assert.equal(history.length, 2);
});

test('曖昧な場合は勝手に統合せず失敗扱いになる', () => {
  const db = makeDb();
  db.prepare(
    "INSERT INTO players (unite_name, unite_name_normalized, created_at, updated_at) VALUES ('Dup', 'dup', 'x', 'x')"
  ).run();
  db.prepare(
    "INSERT INTO players (unite_name, unite_name_normalized, created_at, updated_at) VALUES ('dup', 'dup', 'y', 'y')"
  ).run();
  const result = registerPlayers(db, {
    entries: [{ index: 0, data: { name: 'Dup', rating: 1000 } }],
  });
  assert.equal(result.registered.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].message, /更新先を明示/);
});

test('JSON Import フロー(preview -> register)', () => {
  const db = makeDb();
  const text = JSON.stringify([
    { name: 'JsonA', rank: 'Legend', rating: 1700, win_rate: 54.3, battles: 3210 },
    { name: 'JsonB', rank: 'Master', rank_points: 527, win_rate: 51.8, battles: 1870 },
  ]);
  const parsed = parseBulkEntries(text, 'json');
  const preview = buildPreview(db, { entries: parsed.entries });
  assert.equal(preview.entries.length, 2);
  assert.ok(preview.entries.every((e) => e.suggestedResolution.action === 'create'));

  const registered = registerPlayers(db, {
    source: 'json-import',
    entries: preview.entries.map((e) => ({
      index: e.index,
      data: e.data,
      resolution: e.suggestedResolution,
    })),
  });
  assert.equal(registered.registered.length, 2);
});

test('CSV Import フロー', () => {
  const db = makeDb();
  const parsed = parseBulkEntries('name,rank,rating,win_rate,battles\nCsvA,Legend,1700,54.3,3210\nCsvB,Master,480,51.8,1870', 'csv');
  assert.equal(parsed.format, 'csv');
  const preview = buildPreview(db, { entries: parsed.entries });
  assert.ok(preview.ok);
  const registered = registerPlayers(db, {
    source: 'csv-import',
    entries: preview.entries.map((e) => ({ index: e.index, data: e.data, resolution: e.suggestedResolution })),
  });
  assert.equal(registered.registered.length, 2);
});

test('CSV Importはcurrent/peakのrank fieldsを受け付ける', () => {
  const db = makeDb();
  const parsed = parseBulkEntries(
    'name,rank,rank_class,peak_rank,peak_rank_points\nPeakCsv,Ultra,5,Legend,3004',
    'csv'
  );
  assert.deepEqual(parsed.entries[0], {
    name: 'PeakCsv',
    rank: 'Ultra',
    rank_class: '5',
    peak_rank: 'Legend',
    peak_rank_points: '3004',
  });
  const result = registerPlayers(db, {
    source: 'csv-import',
    entries: [{ index: 0, data: parsed.entries[0] }],
  });
  assert.equal(result.failed.length, 0);
  assert.equal(latestExternalStats(db, result.registered[0].playerId).peak_rank_points, 3004);
});

test('プレビューは不正行をok:falseで返す', () => {
  const db = makeDb();
  const preview = buildPreview(db, {
    entries: [{ name: '' }, { name: 'Bad', win_rate: 543 }, { name: 'Good', rating: 100 }],
  });
  assert.equal(preview.ok, false);
  assert.equal(preview.entries[0].ok, false);
  assert.equal(preview.entries[1].ok, false);
  assert.equal(preview.entries[2].ok, true);
});

test('registerPlayersはサーバー側で再検証する(クライアント偽装に強い)', () => {
  const db = makeDb();
  const result = registerPlayers(db, {
    entries: [{ index: 0, data: { name: 'Evil', win_rate: 9999 } }],
  });
  assert.equal(result.registered.length, 0);
  assert.equal(result.failed.length, 1);
});

test('observed_atとsourceが記録されdelta計算できる', () => {
  const db = makeDb();
  const created = registerEntry(db, VALID({ name: 'Hist', rating: 100 }), { action: 'create' }, { observedAt: '2026-08-20T00:00:00Z' });
  registerEntry(
    db,
    VALID({ name: 'Hist', rating: 120 }),
    { action: 'update', playerId: created.player.id },
    { observedAt: '2026-08-24T00:00:00Z', source: 'ocr' }
  );
  const history = externalStatsHistory(db, created.player.id);
  assert.deepEqual(history.map((h) => h.observed_at), ['2026-08-20T00:00:00Z', '2026-08-24T00:00:00Z']);
  const delta = statsDelta(history);
  assert.equal(delta.rating, 20);
  assert.equal(latestExternalStats(db, created.player.id).source, 'ocr');
});

test('link: Discord ID紐付けと競合チェック', () => {
  const db = makeDb();
  const a = registerEntry(db, VALID({ name: 'LinkMe' }), { action: 'create' }, {});
  const linked = linkDiscordUser(db, a.player.id, '123456789012345678');
  assert.equal(linked.discord_user_id, '123456789012345678');

  const b = registerEntry(db, VALID({ name: 'Other' }), { action: 'create' }, {});
  assert.throws(() => linkDiscordUser(db, b.player.id, '123456789012345678'), /紐付/);
});

test('ensureRatingは二重作成しない', () => {
  const db = makeDb();
  const player = registerEntry(db, VALID({ name: 'RateOnce' }), { action: 'create' }, {}).player;
  const before = getDisplayProfile(db, player.id).unitexRating;
  ensureRating(db, player.id);
  const after = getDisplayProfile(db, player.id).unitexRating;
  assert.deepEqual(before.mu, after.mu);
});

test('除外後の非連続indexでも残り行が登録される', () => {
  const db = makeDb();
  const result = registerPlayers(db, {
    source: 'json-import',
    entries: [
      { index: 0, data: { name: 'GapA', rank: 'Master', rank_points: 400 }, resolution: { action: 'create' } },
      { index: 2, data: { name: 'GapB', rank: 'Master', rank_points: 600 }, resolution: { action: 'create' } },
    ],
  });
  assert.equal(result.registered.length, 2);
  assert.equal(result.failed.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM players').get().c, 2);
});

test('JSON由来でも非連続indexで登録できる(preview -> register)', () => {
  const db = makeDb();
  const text = JSON.stringify([
    { name: 'JsonGapA', rank: 'Legend', rating: 1700 },
    { name: 'JsonGapB', rank: 'Master', rank_points: 450 },
    { name: 'JsonGapC', rank: 'Ultra', rank_class: 1 },
  ]);
  const parsed = parseBulkEntries(text, 'json');
  // 中央行(index 1)を除外し、元のindexを保持したままプレビューへ渡す
  const entries = parsed.entries
    .map((data, i) => ({ index: i, data }))
    .filter((e) => e.index !== 1);
  const preview = buildPreview(db, { entries });
  assert.deepEqual(preview.entries.map((e) => e.index), [0, 2]);

  const result = registerPlayers(db, {
    source: 'json-import',
    entries: preview.entries.map((e) => ({
      index: e.index,
      data: e.data,
      resolution: e.suggestedResolution,
    })),
  });
  assert.equal(result.registered.length, 2);
  assert.equal(result.failed.length, 0);
});

test('CSV由来でも非連続indexで登録できる', () => {
  const db = makeDb();
  const parsed = parseBulkEntries(
    // import-parser.js に rank_class 列のエイリアスが無いため、
    // クラス必須ランクではなく Master+rating(MP エイリアス)で rank 付き意図を維持する
    'name,rank,rating,battles\nRowA,Master,300,100\nRowB,Master,320,101\nRowC,Master,340,102',
    'csv'
  );
  assert.equal(parsed.format, 'csv');
  const entries = parsed.entries.map((data, i) => ({ index: i, data })).filter((e) => e.index !== 1);
  const preview = buildPreview(db, { entries });
  assert.deepEqual(preview.entries.map((e) => e.index), [0, 2]);

  const result = registerPlayers(db, {
    source: 'csv-import',
    entries: preview.entries.map((e) => ({ index: e.index, data: e.data, resolution: e.suggestedResolution })),
  });
  assert.equal(result.registered.length, 2);
  assert.equal(result.failed.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM players').get().c, 2);
});

test('valid+invalid混在ではvalidのみ永続化', () => {
  const db = makeDb();
  const result = registerPlayers(db, {
    source: 'manual',
    entries: [
      { index: 0, data: { name: 'MixA', rating: 1000 } },
      { index: 1, data: { name: 'MixBad', win_rate: 9999 } },
      { index: 2, data: { name: 'MixC', rating: 1010 } },
    ],
  });
  assert.equal(result.registered.length, 2);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].index, 1);
  const names = db.prepare('SELECT unite_name FROM players ORDER BY unite_name').all().map((r) => r.unite_name);
  assert.deepEqual(names, ['MixA', 'MixC']);
});

test('予期しない例外でバッチ全体がROLLBACKされる', () => {
  const db = makeDb();
  registerPlayers(db, {
    entries: [{ index: 0, data: { name: 'OrigSeed', rating: 1000 } }],
  });

  const origPrepare = db.prepare.bind(db);
  let insertCount = 0;
  db.prepare = (sql) => {
    if (sql.includes('INSERT INTO external_stats')) {
      insertCount += 1;
      if (insertCount >= 2) throw new Error('simulated db failure');
    }
    return origPrepare(sql);
  };
  try {
    assert.throws(
      () =>
        registerPlayers(db, {
          entries: [
            { index: 0, data: { name: 'FreshOne', rating: 1100 } },
            { index: 1, data: { name: 'FreshTwo', rating: 1200 } },
          ],
        }),
      /simulated db failure/
    );
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(insertCount, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM players').get().c, 1);
});

test('任意playerIdへの明示updateは候補外なら拒否', () => {
  const db = makeDb();
  const created = registerPlayers(db, {
    entries: [
      { index: 0, data: { name: 'TargetX', rating: 1111 }, resolution: { action: 'create' } },
      { index: 1, data: { name: 'OtherY', rating: 2222 }, resolution: { action: 'create' } },
    ],
  });
  assert.equal(created.failed.length, 0);
  const x = created.registered.find((r) => r.uniteName === 'TargetX');
  const y = created.registered.find((r) => r.uniteName === 'OtherY');

  const result = registerPlayers(db, {
    entries: [
      {
        index: 0,
        data: { name: 'TargetX', rating: 1234 },
        resolution: { action: 'update', playerId: y.playerId },
      },
    ],
  });
  assert.equal(result.registered.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].message, /候補に含まれていない|含まれていません/);
  assert.equal(latestExternalStats(db, x.playerId).rating, 1111);
});

test('buildPreviewは明示されたindexを保持する', () => {
  const db = makeDb();
  const preview = buildPreview(db, {
    entries: [
      { index: 5, data: { name: 'IdxFive' } },
      { index: 9, data: { name: 'IdxNine' } },
    ],
  });
  assert.deepEqual(preview.entries.map((e) => e.index), [5, 9]);
});

test('重複indexのbatchは登録開始前に拒否され、誰も誤登録されない', () => {
  const db = makeDb();
  const result = registerPlayers(db, {
    source: 'manual',
    entries: [
      { index: 0, data: { name: 'Alice', rating: 1000 } },
      { index: 0, data: { name: 'Bob', rating: 2000 } },
    ],
  });
  assert.equal(result.registered.length, 0);
  assert.equal(result.failed.length, 2);
  for (const failure of result.failed) {
    assert.match(failure.message, /重複/);
  }
  // Alice も Bob も DB に存在しない
  assert.equal(searchPlayersByName(db, 'Alice').length, 0);
  assert.equal(searchPlayersByName(db, 'Bob').length, 0);

  // プレビュー側でもduplicate-indexが検出される
  const preview = buildPreview(db, {
    entries: [
      { index: 0, data: { name: 'Alice' } },
      { index: 0, data: { name: 'Bob' } },
    ],
  });
  assert.ok(
    preview.conflicts.some((c) => c.type === 'duplicate-index'),
    'preview should surface duplicate-index conflict'
  );
});

test('重複indexを含むbatchでは、重複していない行も登録しない(batch全体拒否)', () => {
  const db = makeDb();
  const result = registerPlayers(db, {
    source: 'json-import',
    entries: [
      { index: 0, data: { name: 'CleanRow', rating: 1200 } },
      { index: 3, data: { name: 'DupOne', rating: 1300 } },
      { index: 3, data: { name: 'DupTwo', rating: 1400 } },
    ],
  });
  assert.equal(result.registered.length, 0);
  assert.equal(result.failed.length, 3);
  assert.equal(searchPlayersByName(db, 'CleanRow').length, 0);
});

test('Discord ID一致済みへのcreate指定は行単位エラーになりbatchは続行する', () => {
  const db = makeDb();
  const existing = registerEntry(
    db,
    VALID({ name: 'OwnerOfId', discord_user_id: '123456789012345678' }),
    { action: 'create' },
    {}
  );

  const result = registerPlayers(db, {
    source: 'ocr',
    entries: [
      // Discord ID衝突 + create -> 行単位でfailed
      {
        index: 0,
        data: { name: 'ImpostorA', discord_user_id: '123456789012345678' },
        resolution: { action: 'create' },
      },
      // 同一batch内の正常行は保存される
      { index: 1, data: { name: 'InnocentB', rating: 1500 }, resolution: { action: 'create' } },
    ],
  });

  assert.equal(result.registered.length, 1);
  assert.equal(result.registered[0].uniteName, 'InnocentB');
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].index, 0);
  assert.match(result.failed[0].message, /新規作成できません/);
  // batch全体ROLLBACKにはならない(InnocentBが永続化済み)
  assert.equal(searchPlayersByName(db, 'InnocentB').length, 1);
  // ImpostorAは作成されていない
  assert.equal(searchPlayersByName(db, 'ImpostorA').length, 0);
  // OwnerOfIdの紐付けは変化なし
  const row = db
    .prepare('SELECT discord_user_id FROM players WHERE id = ?')
    .get(existing.player.id);
  assert.equal(row.discord_user_id, '123456789012345678');
});

test('UID一致済みへのcreate指定も行単位エラーになる', () => {
  const db = makeDb();
  registerEntry(db, VALID({ name: 'UidOwner', uid: '#UIDOWN1' }), { action: 'create' }, {});

  const result = registerPlayers(db, {
    source: 'ocr',
    entries: [
      {
        index: 0,
        data: { name: 'ImpostorC', uid: '#UIDOWN1' },
        resolution: { action: 'create' },
      },
    ],
  });

  assert.equal(result.registered.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].message, /新規作成できません/);
  assert.equal(searchPlayersByName(db, 'ImpostorC').length, 0);
});

test('exact-name一致のみの場合はcreateで別プレイヤーとして登録できる(仕様)', () => {
  const db = makeDb();
  registerEntry(db, VALID({ name: 'SameName', rating: 1000 }), { action: 'create' }, {});

  const result = registerPlayers(db, {
    source: 'manual',
    entries: [
      {
        index: 0,
        data: { name: 'SameName', rating: 2222 },
        resolution: { action: 'create' },
      },
    ],
  });

  assert.equal(result.registered.length, 1);
  const sameNamed = searchPlayersByName(db, 'SameName');
  assert.equal(sameNamed.length, 2); // 意図的な別人物登録として成立
});
