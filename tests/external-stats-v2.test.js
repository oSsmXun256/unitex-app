import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import {
  createPlayer,
  getDisplayProfile,
  getPlayer,
  registerEntry,
} from '../core/player-service.js';
import { registerPlayers } from '../app/routes/api.js';
import {
  externalPokemonStatsForStatsId,
  externalStatsHistory,
  latestExternalStats,
  latestExternalStatsFingerprint,
} from '../core/external-stats.js';

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'data',
  'migrations'
);

const V2_EXTERNAL_COLUMNS = Object.freeze([
  'rank_class',
  'rank_points',
  'mvp_rate',
  'wins',
  'losses',
  'mvps',
  'knockouts',
  'score',
  'streak_current',
  'streak_loss',
  'streak_best',
  'guild',
  'favorite_pokemon',
  'source_fingerprint',
  'match_history_json',
]);

function makeDb() {
  return openDatabase(':memory:');
}

const VALID = (raw) => validateEntry(raw);

function removeSqliteFiles(filePath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(`${filePath}${suffix}`, { force: true });
    } catch {}
  }
}

test('v2-1a: 新規DBはv2カラム・external_pokemon_stats・インデックスを持つ', () => {
  const db = makeDb();
  const statCols = db.prepare('PRAGMA table_info(external_stats)').all().map((c) => c.name);
  for (const col of V2_EXTERNAL_COLUMNS) {
    assert.ok(statCols.includes(col), `external_stats should have column ${col}`);
  }
  for (const col of ['peak_rank', 'peak_rank_class', 'peak_rank_points']) {
    assert.ok(statCols.includes(col), `external_stats should have column ${col}`);
  }
  const pokeCols = db
    .prepare('PRAGMA table_info(external_pokemon_stats)')
    .all()
    .map((c) => c.name);
  assert.deepEqual(pokeCols, ['id', 'external_stats_id', 'slot', 'pokemon_name', 'games', 'win_rate']);
  const indexNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all()
    .map((r) => r.name);
  assert.ok(indexNames.includes('idx_external_pokemon_stats_ext'));
  assert.ok(indexNames.includes('idx_external_stats_fingerprint'));
});

test('v2-1b: 手動001+002でシードした既存FILE DBへの003適用はクリーンでレガシー行がNULL拡張で生存する', () => {
  const tmpPath = path.join(
    os.tmpdir(),
    `unitex-test-v2-${process.pid}-${randomUUID()}.sqlite`
  );
  removeSqliteFiles(tmpPath);
  let seeded = null;
  let migrated = null;
  try {
    seeded = new DatabaseSync(tmpPath);
    seeded.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_init.sql'), 'utf8'));
    seeded.exec(
      fs.readFileSync(path.join(MIGRATIONS_DIR, '002_player_ratings_unique_current.sql'), 'utf8')
    );
    seeded.exec(
      'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)'
    );
    const markApplied = seeded.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
    markApplied.run('001_init.sql', '2026-01-01T00:00:00.000Z');
    markApplied.run('002_player_ratings_unique_current.sql', '2026-01-01T00:00:00.000Z');
    seeded
      .prepare(
        "INSERT INTO players (unite_name, unite_name_normalized, created_at, updated_at) VALUES ('LegacyOcr', 'legacyocr', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')"
      )
      .run();
    seeded
      .prepare(
        `INSERT INTO external_stats (player_id, season_id, rank, rating, win_rate, battles, observed_at, source, created_at)
         VALUES (?, NULL, 'Veteran', 1800, 51.2, 900, '2026-07-15T00:00:00.000Z', 'ocr', '2026-07-15T00:00:00.000Z')`
      )
      .run(1);
    seeded.close();
    seeded = null;

    migrated = openDatabase(tmpPath);
    const applied = dbMigrationNames(migrated);
    assert.deepEqual(applied, [
      '001_init.sql',
      '002_player_ratings_unique_current.sql',
      '003_external_stats_v2.sql',
      '004_peak_rank.sql',
      '005_matches.sql',
      '006_global_rating.sql',
      '007_rating_sources.sql',
      '008_match_scores_index.sql',
      '009_discord_name.sql',
    ]);

    const statCols = migrated.prepare('PRAGMA table_info(external_stats)').all().map((c) => c.name);
    for (const col of V2_EXTERNAL_COLUMNS) {
      assert.ok(statCols.includes(col), `migrated external_stats should have column ${col}`);
    }
    assert.ok(
      migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'external_pokemon_stats'")
        .get()
    );

    const legacy = migrated.prepare('SELECT * FROM external_stats WHERE id = 1').get();
    assert.equal(legacy.player_id, 1);
    assert.equal(legacy.rank, 'Veteran');
    assert.equal(legacy.rating, 1800);
    assert.equal(legacy.win_rate, 51.2);
    assert.equal(legacy.battles, 900);
    for (const col of V2_EXTERNAL_COLUMNS) {
      assert.equal(legacy[col], null, `legacy row ${col} should survive as NULL`);
    }
    assert.equal(legacy.peak_rank, null);
    assert.equal(legacy.peak_rank_class, null);
    assert.equal(legacy.peak_rank_points, null);

    const inserted = migrated
      .prepare(
        'INSERT INTO external_pokemon_stats (external_stats_id, slot, pokemon_name, games, win_rate) VALUES (?, ?, ?, ?, ?)'
      )
      .run(1, 1, 'Venusaur', 42, 48.8);
    assert.ok(Number(inserted.lastInsertRowid) > 0);
  } finally {
    if (seeded) seeded.close();
    if (migrated) migrated.close();
    removeSqliteFiles(tmpPath);
  }
});

function dbMigrationNames(db) {
  return db
    .prepare('SELECT name FROM _migrations ORDER BY name')
    .all()
    .map((r) => r.name);
}

test('v2-2: registerPlayersのフルスナップショットがexternal_stats全カラム・ポケモン行・表示モデルに永続化される', () => {
  const db = makeDb();
  const matchHistory = [
    { battleId: 'm-101', result: 'win', pokemon: 'Greninja', kills: 7 },
    { battleId: 'm-102', result: 'loss', pokemon: 'Zeraora', kills: 3 },
  ];
  const rawEntry = {
    name: 'SnapShot01',
    rank: 'Ultra',
    rank_class: 5,
    peak_rank: 'Legend',
    peak_rank_points: 3004,
    win_rate: 55,
    battles: 1000,
    wins: 550,
    losses: 450,
    mvp_rate: 12.3,
    mvps: 40,
    knockouts: 320,
    score: 123456,
    streak_current: 7,
    streak_loss: 0,
    streak_best: 15,
    guild: 'GuildX',
    favorite_pokemon: 'Greninja',
    fingerprint: 'fp-1',
    seasonPokemon: [
      { slot: 2, pokemonName: 'Zeraora', games: 120, winRate: 52.5 },
      { slot: 1, pokemonName: 'Greninja', games: 300, winRate: 56.4 },
    ],
    matchHistory,
  };

  const result = registerPlayers(db, {
    source: 'ocr',
    entries: [{ index: 0, data: rawEntry }],
  });
  assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
  assert.equal(result.registered.length, 1);
  const playerId = result.registered[0].playerId;

  const row = latestExternalStats(db, playerId);
  assert.ok(row, 'external_stats row should exist');
  assert.equal(row.rank, 'Ultra');
  assert.equal(row.rank_class, 5);
  assert.equal(row.rating, null);
  assert.equal(row.rank_points, null);
  assert.equal(row.peak_rank, 'Legend');
  assert.equal(row.peak_rank_class, null);
  assert.equal(row.peak_rank_points, 3004);
  assert.equal(row.win_rate, 55);
  assert.equal(row.battles, 1000);
  assert.equal(row.mvp_rate, 12.3);
  assert.equal(row.wins, 550);
  assert.equal(row.losses, 450);
  assert.equal(row.mvps, 40);
  assert.equal(row.knockouts, 320);
  assert.equal(row.score, 123456);
  assert.deepEqual([row.streak_current, row.streak_loss, row.streak_best], [7, 0, 15]);
  assert.equal(row.guild, 'GuildX');
  assert.equal(row.favorite_pokemon, 'Greninja');
  assert.equal(row.source_fingerprint, 'fp-1');
  assert.equal(row.source, 'ocr');

  const mons = externalPokemonStatsForStatsId(db, row.id);
  assert.deepEqual(
    mons.map((m) => [m.slot, m.pokemon_name, m.games, m.win_rate]),
    [
      [1, 'Greninja', 300, 56.4],
      [2, 'Zeraora', 120, 52.5],
    ]
  );
  const profile = getDisplayProfile(db, playerId);
  assert.equal(profile.externalStats.peakRank, 'Legend');
  assert.equal(profile.externalStats.peakRankPoints, 3004);
  assert.deepEqual(profile.externalStats.seasonPokemon, [
    { slot: 1, pokemonName: 'Greninja', games: 300, winRate: 56.4 },
    { slot: 2, pokemonName: 'Zeraora', games: 120, winRate: 52.5 },
  ]);
  assert.deepEqual(
    [
      profile.externalStats.streakCurrent,
      profile.externalStats.streakLoss,
      profile.externalStats.streakBest,
    ],
    [7, 0, 15]
  );
  assert.deepEqual(
    {
      mvpRate: profile.externalStats.mvpRate,
      wins: profile.externalStats.wins,
      losses: profile.externalStats.losses,
      mvps: profile.externalStats.mvps,
      knockouts: profile.externalStats.knockouts,
      score: profile.externalStats.score,
      guild: profile.externalStats.guild,
      favoritePokemon: profile.externalStats.favoritePokemon,
    },
    {
      mvpRate: 12.3,
      wins: 550,
      losses: 450,
      mvps: 40,
      knockouts: 320,
      score: 123456,
      guild: 'GuildX',
      favoritePokemon: 'Greninja',
    }
  );
  assert.deepEqual(profile.externalStats.matchHistory, matchHistory);

  assert.equal(row.match_history_json, JSON.stringify(matchHistory));
  assert.deepEqual(JSON.parse(row.match_history_json), matchHistory);
});

test('getDisplayProfileは破損したmatch historyを空配列として表示する', () => {
  const db = makeDb();
  const created = registerPlayers(db, {
    source: 'manual',
    entries: [{ index: 0, data: { name: 'BrokenHistory', rank: 'Master', rank_points: 500 } }],
  });
  const playerId = created.registered[0].playerId;
  db.prepare('UPDATE external_stats SET match_history_json = ? WHERE player_id = ?').run('{bad', playerId);
  assert.deepEqual(getDisplayProfile(db, playerId).externalStats.matchHistory, []);
});

test('v2-3: streak系はDB側でもINTEGERとして保存される([object Object]回帰ガード)', () => {
  const db = makeDb();
  const created = registerEntry(
    db,
    VALID({ name: 'Streaker', streak_current: 7, streak_loss: 0, streak_best: 15 }),
    { action: 'create' },
    {}
  );
  const row = latestExternalStats(db, created.player.id);
  assert.ok(row);
  assert.equal(typeof row.streak_current, 'number');
  assert.equal(typeof row.streak_loss, 'number');
  assert.equal(typeof row.streak_best, 'number');
  assert.deepEqual([row.streak_current, row.streak_loss, row.streak_best], [7, 0, 15]);

  const sqlTypes = db
    .prepare(
      "SELECT typeof(streak_current) AS cur, typeof(streak_loss) AS loss, typeof(streak_best) AS best FROM external_stats WHERE id = ?"
    )
    .get(row.id);
  assert.equal(sqlTypes.cur, 'integer');
  assert.equal(sqlTypes.loss, 'integer');
  assert.equal(sqlTypes.best, 'integer');

  const profile = getDisplayProfile(db, created.player.id);
  assert.equal(profile.externalStats.streakCurrent, 7);
  assert.equal(profile.externalStats.streakLoss, 0);
  assert.equal(profile.externalStats.streakBest, 15);
});

test('v2-4: 同一fingerprintはスキップ(リネームは適用)、別fingerprintは追記される', () => {
  const db = makeDb();
  const first = registerPlayers(db, {
    source: 'ocr',
    entries: [
      {
        index: 0,
        data: { name: 'FpPlayer', rating: 1500, uid: '#UIDFP', fingerprint: 'fp-dup' },
      },
    ],
  });
  assert.equal(first.failed.length, 0, JSON.stringify(first.failed));
  assert.equal(first.registered.length, 1);
  const playerId = first.registered[0].playerId;
  assert.equal(first.registered[0].skippedExternalStats, undefined);
  assert.equal(externalStatsHistory(db, playerId).length, 1);

  const second = registerPlayers(db, {
    source: 'ocr',
    entries: [
      {
        index: 0,
        data: { name: 'FpPlayerRenamed', rating: 1600, uid: '#UIDFP', fingerprint: 'fp-dup' },
        resolution: { action: 'update', playerId },
      },
    ],
  });
  assert.equal(second.failed.length, 0, JSON.stringify(second.failed));
  assert.equal(second.registered.length, 1);
  assert.equal(second.registered[0].skippedExternalStats, true);
  assert.equal(getPlayer(db, playerId).unite_name, 'FpPlayerRenamed');
  const historyAfterSkip = externalStatsHistory(db, playerId);
  assert.equal(historyAfterSkip.length, 1);
  assert.equal(historyAfterSkip[0].rating, 1500);

  const third = registerPlayers(db, {
    source: 'ocr',
    entries: [
      {
        index: 0,
        data: { name: 'FpPlayerRenamed', rating: 1700, uid: '#UIDFP', fingerprint: 'fp-next' },
        resolution: { action: 'update', playerId },
      },
    ],
  });
  assert.equal(third.failed.length, 0, JSON.stringify(third.failed));
  assert.equal(third.registered[0].skippedExternalStats, undefined);
  const history = externalStatsHistory(db, playerId);
  assert.equal(history.length, 2);
  assert.equal(history[1].rating, 1700);
  assert.equal(history[1].source_fingerprint, 'fp-next');
});

test('v2-5: レガシー互換はrating/rank_pointsを相互同期しrank_classはNULLのまま', () => {
  const db = makeDb();
  const master = registerEntry(
    db,
    VALID({ name: 'LegacyMaster', rank: 'Master', rating: 527 }),
    { action: 'create' },
    {}
  );
  assert.ok(master.player);
  let row = latestExternalStats(db, master.player.id);
  assert.equal(row.rating, 527);
  assert.equal(row.rank_points, 527);
  assert.equal(row.rank_class, null);

  const legend = registerEntry(
    db,
    VALID({ name: 'LegacyLegend', rank: 'Legend', rank_points: 3004 }),
    { action: 'create' },
    {}
  );
  assert.ok(legend.player);
  row = latestExternalStats(db, legend.player.id);
  assert.equal(row.rating, 3004);
  assert.equal(row.rank_points, 3004);
  assert.equal(row.rank_class, null);

  const profile = getDisplayProfile(db, master.player.id);
  assert.equal(profile.externalStats.rating, 527);
  assert.equal(profile.externalStats.rankPoints, 527);
});

test('v2-6: latestExternalStatsFingerprintは無ければnull、あれば最新の値を返す', () => {
  const db = makeDb();
  const ghost = createPlayer(db, { name: 'GhostPlayer' });
  assert.equal(latestExternalStatsFingerprint(db, ghost.id), null);

  const created = registerEntry(
    db,
    VALID({ name: 'Probe', rating: 1200 }),
    { action: 'create' },
    { observedAt: '2026-08-24T00:00:00.000Z' }
  );
  assert.equal(latestExternalStatsFingerprint(db, created.player.id), null);

  registerEntry(
    db,
    VALID({ name: 'Probe', rating: 1300 }),
    { action: 'update', playerId: created.player.id },
    { observedAt: '2026-08-25T00:00:00.000Z', source: 'ocr', fingerprint: 'fp-probe' }
  );
  assert.equal(latestExternalStatsFingerprint(db, created.player.id), 'fp-probe');
});
