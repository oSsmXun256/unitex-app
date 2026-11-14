import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { registerEntry, currentRating, ratingHistory } from '../core/player-service.js';
import { getActiveSeason, setActiveSeason } from '../core/external-stats.js';
import { saveMatch } from '../core/match-service.js';

function makeDb(playerCount = 10) {
  const db = openDatabase(':memory:');
  for (let i = 0; i < playerCount; i += 1) {
    registerEntry(db, validateEntry({ name: `SeasonPlayer${i + 1}` }), { action: 'create' }, {});
  }
  return db;
}

function rows() {
  return ['left', 'right'].flatMap((side, team) =>
    Array.from({ length: 5 }, (_, index) => ({
      side,
      slot: index + 1,
      playerId: team * 5 + index + 1,
      name: `SeasonPlayer${team * 5 + index + 1}`,
    }))
  );
}

function ratedInput({ fingerprint, observedAt, winner, scores }) {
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

const SEASON1_MATCH = {
  fingerprint: 'sha256:season-s1',
  observedAt: '2026-01-10T12:00:00.000Z',
  winner: 'left',
  scores: { left: 200, right: 50 },
};
const SEASON2_MATCH = {
  fingerprint: 'sha256:season-s2',
  observedAt: '2026-04-10T12:00:00.000Z',
  winner: 'right',
  scores: { left: 60, right: 210 },
};

test('MMR is global: ratings persist across seasons with a single current row', () => {
  const db = makeDb();
  const season1 = getActiveSeason(db);
  saveMatch(db, ratedInput(SEASON1_MATCH), { applyRating: true });
  const afterSeason1 = currentRating(db, 1);
  assert.equal(afterSeason1.games, 1);

  db.prepare('INSERT INTO seasons (name, is_active, started_at) VALUES (?, 0, ?)').run(
    'Season 2',
    new Date().toISOString()
  );
  const season2 = db.prepare('SELECT * FROM seasons WHERE name = ?').get('Season 2');
  setActiveSeason(db, season2.id);
  assert.equal(getActiveSeason(db).id, season2.id);

  saveMatch(db, ratedInput(SEASON2_MATCH), { applyRating: true });
  // games accumulate across the season boundary; only one current row exists.
  const current = currentRating(db, 1);
  assert.equal(current.games, 2);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = 1 AND is_current = 1').get().count,
    1
  );
  // season_id is provenance: the newest row belongs to season 2, history kept.
  assert.equal(current.season_id, season2.id);
  const history = ratingHistory(db, 1);
  assert.ok(history.some((row) => row.season_id === season1.id));
  assert.ok(history.some((row) => row.season_id === season2.id));
});

test('switching back keeps one active season and untouched ratings', () => {
  const db = makeDb();
  const season1 = getActiveSeason(db);
  saveMatch(db, ratedInput(SEASON1_MATCH), { applyRating: true });
  db.prepare('INSERT INTO seasons (name, is_active, started_at) VALUES (?, 0, ?)').run(
    'Season 2',
    new Date().toISOString()
  );
  const season2 = db.prepare('SELECT * FROM seasons WHERE name = ?').get('Season 2');
  setActiveSeason(db, season2.id);
  setActiveSeason(db, season1.id);
  assert.equal(getActiveSeason(db).id, season1.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM seasons WHERE is_active = 1').get().count, 1);
  assert.equal(currentRating(db, 1).games, 1);
});

test('DB constraints: single current rating per player, single active season', () => {
  const db = makeDb(1);
  assert.throws(() =>
    db
      .prepare(
        `INSERT INTO player_ratings (player_id, season_id, mu, sigma, games, is_current, created_at)
         VALUES (1, NULL, 25, 8, 0, 1, ?)`
      )
      .run(new Date().toISOString())
  );
  assert.throws(() =>
    db.prepare("INSERT INTO seasons (name, is_active) VALUES ('Dupe', 1)").run()
  );
});

test('setActiveSeason rejects unknown ids without touching the active season', () => {
  const db = makeDb(1);
  const before = getActiveSeason(db);
  assert.throws(() => setActiveSeason(db, 999999), /見つかりません/);
  assert.equal(getActiveSeason(db).id, before.id);
});
