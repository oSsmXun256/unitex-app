import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import {
  currentRating,
  ensureRating,
  ratingHistory,
  registerEntry,
  saveRating,
} from '../core/player-service.js';
import { getActiveSeason } from '../core/external-stats.js';
import { rateTeams } from '../core/rating.js';
import { rebuildMatchRatings, saveMatch } from '../core/match-service.js';

function makeDb(playerCount = 10) {
  const db = openDatabase(':memory:');
  for (let i = 0; i < playerCount; i += 1) {
    registerEntry(db, validateEntry({ name: `SeedPlayer${i + 1}` }), { action: 'create' }, {});
  }
  return db;
}

function rows() {
  return ['left', 'right'].flatMap((side, team) =>
    Array.from({ length: 5 }, (_, index) => ({
      side,
      slot: index + 1,
      playerId: team * 5 + index + 1,
      name: `SeedPlayer${team * 5 + index + 1}`,
    }))
  );
}

function ratedInputAt({ fingerprint, observedAt, winner, scores }) {
  return {
    sourceFingerprint: fingerprint,
    winner,
    teamScores: { ...scores },
    observedAt,
    source: 'ocr',
    confirmed: true,
    players: rows(),
  };
}

const MATCH_A = {
  fingerprint: 'sha256:seed-a',
  observedAt: '2026-01-10T12:00:00.000Z',
  winner: 'left',
  scores: { left: 241, right: 40 },
};
const MATCH_B = {
  fingerprint: 'sha256:seed-b',
  observedAt: '2026-03-20T12:00:00.000Z',
  winner: 'right',
  scores: { left: 55, right: 300 },
};

function seedRows(db, playerId) {
  return db
    .prepare("SELECT * FROM player_ratings WHERE player_id = ? AND source = 'profile-seed' ORDER BY id ASC")
    .all(playerId);
}

function snapshotSeeds(db, count = 10) {
  const out = new Map();
  for (let i = 1; i <= count; i += 1) out.set(i, seedRows(db, i).map((row) => ({ ...row })));
  return out;
}

function assertSameSeeds(actual, expected) {
  assert.equal(actual.size, expected.size);
  for (const [id, rows] of expected) {
    assert.deepEqual(
      actual.get(id),
      rows,
      `player ${id}: profile seed must be untouched by replay`
    );
  }
}

test('profile seedはplayerごとに1件だけで重複生成されない', () => {
  const db = makeDb(3);
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(seedRows(db, i).length, 1);
    ensureRating(db, i);
    ensureRating(db, i, { mu: 99, sigma: 1 });
    assert.equal(seedRows(db, i).length, 1);
    assert.notEqual(seedRows(db, i)[0].mu, 99);
  }
  assert.throws(() =>
    db
      .prepare(
        `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
         VALUES (1, NULL, 25, 8, 0, 0, ?, 'profile-seed')`
      )
      .run(new Date().toISOString())
  );
});

test('replayを繰り返してもseedは不変でmatch行だけ再生成される', () => {
  const db = makeDb();
  saveMatch(db, ratedInputAt(MATCH_A), { applyRating: true });
  saveMatch(db, ratedInputAt(MATCH_B), { applyRating: true });
  const seedsBefore = snapshotSeeds(db);
  const matchCountBefore = db
    .prepare("SELECT COUNT(*) AS count FROM player_ratings WHERE source = 'match'")
    .get().count;
  assert.equal(matchCountBefore, 20);

  const first = rebuildMatchRatings(db);
  assert.equal(first.adjustments, 0);
  const second = rebuildMatchRatings(db);
  assertSameSeeds(snapshotSeeds(db), seedsBefore);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM player_ratings WHERE source = 'match'").get().count,
    20
  );
  assert.deepEqual(second.skipped, []);
});

test('saveRatingはmanual-adjustmentとして即時反映されreplayでも失われない', () => {
  const db = makeDb();
  saveMatch(db, ratedInputAt(MATCH_A), { applyRating: true });
  saveMatch(db, ratedInputAt(MATCH_B), { applyRating: true });
  const seedsBefore = snapshotSeeds(db);

  const adjusted = saveRating(db, 1, { mu: 40, sigma: 2 }, 2);
  assert.equal(adjusted.source, 'manual-adjustment');
  assert.equal(adjusted.mu, 40);
  const adjustmentCreated = adjusted.created_at;

  const rebuild = rebuildMatchRatings(db);
  assert.equal(rebuild.adjustments, 1);
  const final = currentRating(db, 1);
  // Adjustmentは全試合より後に記録されたため最終状態になる。
  assert.equal(final.mu, 40);
  assert.equal(final.sigma, 2);
  assert.equal(final.games, 2);
  assert.equal(final.source, 'manual-adjustment');
  // 書き直されても元のcreated_atとseason provenanceを保持する。
  assert.equal(final.created_at, adjustmentCreated);
  // 他playerはadjustmentの影響を受けず通常replayされる。
  assert.equal(currentRating(db, 2).games, 2);
  assertSameSeeds(snapshotSeeds(db), seedsBefore);
  // 決定的: もう一度replayしても同一。
  rebuildMatchRatings(db);
  const again = currentRating(db, 1);
  assert.equal(again.mu, 40);
  assert.equal(again.games, 2);
});

test('試合間のadjustmentはその位置で効き巻き戻りは起きない', () => {
  const db = makeDb();
  saveMatch(db, ratedInputAt(MATCH_A), { applyRating: true });
  saveMatch(db, ratedInputAt(MATCH_B), { applyRating: true });
  const seasonId = getActiveSeason(db).id;

  // 試合AとBの間に記録された補正を直接挿入する。
  db.prepare(
    `INSERT INTO player_ratings
       (player_id, season_id, mu, sigma, games, is_current, created_at, match_id, source)
     VALUES (1, ?, 30, 3, 1, 0, '2026-02-01T00:00:00.000Z', NULL, 'manual-adjustment')`
  ).run(seasonId);

  rebuildMatchRatings(db);
  const seedsIntact = seedRows(db, 1).length === 1;

  // 期待値: seed → A → adjustment(30,3,1) → B を独立に計算する。
  const seedOf = (id) => {
    const row = seedRows(db, id)[0];
    return { mu: row.mu, sigma: row.sigma };
  };
  const teamOf = (ids, states) => ids.map((id) => ({ mu: states.get(id).mu, sigma: states.get(id).sigma }));
  const stateA = new Map();
  for (let i = 1; i <= 10; i += 1) stateA.set(i, seedOf(i));
  const leftIds = [1, 2, 3, 4, 5];
  const rightIds = [6, 7, 8, 9, 10];
  const [ratedLeftA, ratedRightA] = rateTeams([teamOf(leftIds, stateA), teamOf(rightIds, stateA)], [0, 1]);
  const afterA = new Map();
  ratedLeftA.forEach((value, index) => afterA.set(leftIds[index], { ...value, games: 1 }));
  ratedRightA.forEach((value, index) => afterA.set(rightIds[index], { ...value, games: 1 }));
  // AdjustmentがAの後・Bの前に適用される。
  afterA.set(1, { mu: 30, sigma: 3, games: 1 });
  const [ratedLeftB, ratedRightB] = rateTeams([teamOf(leftIds, afterA), teamOf(rightIds, afterA)], [1, 0]);
  const expectedP1 = ratedLeftB[0];

  const final = currentRating(db, 1);
  assert.ok(Math.abs(final.mu - expectedP1.mu) < 1e-9, `mu reflects between-match adjustment: ${final.mu} vs ${expectedP1.mu}`);
  assert.ok(Math.abs(final.sigma - expectedP1.sigma) < 1e-9);
  assert.equal(final.games, 2);
  assert.ok(seedsIntact);

  const beforeFinal = JSON.stringify({ mu: final.mu, sigma: final.sigma, games: final.games });
  rebuildMatchRatings(db);
  const again = currentRating(db, 1);
  assert.equal(JSON.stringify({ mu: again.mu, sigma: again.sigma, games: again.games }), beforeFinal);
});

test('legacy source=profile行はseed/adjustmentへ移行される', () => {
  const db = makeDb(1);
  const applied = db
    .prepare('SELECT name FROM _migrations WHERE name IN (?, ?)')
    .all('007_rating_sources.sql', '008_match_scores_index.sql')
    .map((row) => row.name)
    .sort();
  assert.deepEqual(applied, ['007_rating_sources.sql', '008_match_scores_index.sql']);
  assert.equal(seedRows(db, 1).length, 1);
  saveRating(db, 1, { mu: 28, sigma: 5 }, 0);
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = 1 AND source = 'manual-adjustment'")
      .get().count,
    1
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = 1').get().count,
    2
  );
});

test('007移行SQL: 006時点のlegacy行を最古seed+残りadjustmentへ振り分ける', () => {  const migrationsDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'data',
    'migrations'
  );
  const db = new DatabaseSync(':memory:');
  for (const name of [
    '001_init.sql',
    '002_player_ratings_unique_current.sql',
    '003_external_stats_v2.sql',
    '004_peak_rank.sql',
    '005_matches.sql',
    '006_global_rating.sql',
  ]) {
    db.exec(fs.readFileSync(path.join(migrationsDir, name), 'utf8'));
  }
  const ts = '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO players (unite_name, unite_name_normalized, created_at, updated_at)
     VALUES ('Legacy', 'legacy', ?, ?)`
  ).run(ts, ts);
  // 006時点の語彙: seedも補正も source='profile' で区別が付かない。
  db.prepare(
    `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
     VALUES (1, NULL, 20, 8, 0, 0, ?, 'profile'), (1, NULL, 22, 7, 0, 1, ?, 'profile')`
  ).run(ts, ts);
  db.exec(fs.readFileSync(path.join(migrationsDir, '007_rating_sources.sql'), 'utf8'));

  const rows = db
    .prepare('SELECT mu, source, is_current FROM player_ratings WHERE player_id = 1 ORDER BY id ASC')
    .all();
  assert.deepEqual(
    rows.map((row) => row.source),
    ['profile-seed', 'manual-adjustment']
  );
  assert.equal(rows[0].mu, 20);
  // seed単一制約が有効になる。
  assert.throws(() =>
    db
      .prepare(
        `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
         VALUES (1, NULL, 25, 8, 0, 0, ?, 'profile-seed')`
      )
      .run(ts)
  );
  db.close();
});

test('ensureRating: 真のseed競合(UNIQUE敗北)は既存seedへfallbackする', () => {
  // 単一文は原子的なため、勝者の行が残る真の競合は同一コネクション内では
  // 再現できない (TRIGGERの効果も巻き戻る)。同一ファイルへの2接続で
  // SELECT→INSERTの隙間に勝者がcommitする形で再現する。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitex-seed-race-'));
  const file = path.join(dir, 'race.sqlite3');
  const connB = openDatabase(file);
  const connA = openDatabase(file);
  try {
    registerEntry(connB, validateEntry({ name: 'RacePlayer' }), { action: 'create' }, {});
    connB.prepare('DELETE FROM player_ratings WHERE player_id = 1').run();
    const activeSeason = getActiveSeason(connA).id;
    // connBのseed確認SELECTは空を返す。この直後、勝者connAがcommitする。
    const realPrepare = connB.prepare.bind(connB);
    let injected = false;
    const proxyB = new Proxy(connB, {
      get(target, property, receiver) {
        if (property === 'prepare') {
          return (sql, ...rest) => {
            if (!injected && String(sql).includes('profile-seed') && String(sql).trimStart().startsWith('INSERT')) {
              injected = true;
              connA
                .prepare(
                  `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at, source)
                   VALUES (1, ?, 77, 7, 0, 1, '2026-01-01T00:00:00.000Z', 'profile-seed')`
                )
                .run(activeSeason);
            }
            return realPrepare(sql, ...rest);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const fallback = ensureRating(proxyB, 1, { mu: 1, sigma: 1 });
    // 勝者の値(77/7)が返り、自分の初期値(1/1)で上書きされていない。
    assert.equal(fallback.mu, 77);
    assert.equal(fallback.sigma, 7);
    assert.equal(fallback.source, 'profile-seed');
    assert.equal(seedRows(connB, 1).length, 1);
    assert.equal(
      connB.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = 1 AND is_current = 1').get().count,
      1
    );
  } finally {
    connA.close();
    connB.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureRating: seed不存在のINSERT失敗(FK違反)は握り潰さずthrowする', () => {
  const db = makeDb(1);
  assert.throws(() => ensureRating(db, 999999), /FOREIGN KEY/i);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = 999999').get().count,
    0
  );
});

test('ensureRating: seedはあるがcurrentが無い状態は復旧しinvariantを保つ', () => {
  const db = makeDb(1);
  const seedId = seedRows(db, 1)[0].id;
  db.prepare('UPDATE player_ratings SET is_current = 0 WHERE player_id = 1').run();
  // INSERT自体を失敗させても(ここではTRIGGERでABORT)、seed実在によりfallbackする。
  db.exec(`CREATE TRIGGER seed_abort_trigger BEFORE INSERT ON player_ratings
    WHEN NEW.source = 'profile-seed' AND NEW.player_id = 1
    BEGIN SELECT RAISE(ABORT, 'simulated insert failure'); END`);
  try {
    const recovered = ensureRating(db, 1, { mu: 1, sigma: 1 });
    assert.equal(recovered.id, seedId);
  } finally {
    db.exec('DROP TRIGGER seed_abort_trigger');
  }
  assert.equal(seedRows(db, 1).length, 1);
  const current = currentRating(db, 1);
  assert.equal(current.id, seedId);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = 1 AND is_current = 1').get().count,
    1
  );
});
