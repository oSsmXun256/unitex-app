import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { registerEntry, currentRating } from '../core/player-service.js';
import {
  findLogicalDuplicateMatches,
  getMatch,
  listMatches,
  previewMatch,
  normalizeMatchObservation,
  normalizeSide,
  rebuildMatchRatings,
  resolveMatchPlayers,
  saveMatch,
  validateMatchPayload,
} from '../core/match-service.js';

function makeDb(playerCount = 0) {
  const db = openDatabase(':memory:');
  for (let i = 0; i < playerCount; i += 1) {
    registerEntry(db, validateEntry({ name: `MatchPlayer${i + 1}` }), { action: 'create' }, {});
  }
  return db;
}

function rows({ mapped = false, names = null } = {}) {
  return ['left', 'right'].flatMap((side, team) =>
    Array.from({ length: 5 }, (_, index) => ({
      side,
      slot: index + 1,
      name: names?.[team * 5 + index] ?? `MatchPlayer${team * 5 + index + 1}`,
      ...(mapped ? { playerId: team * 5 + index + 1 } : {}),
      pokemon: index === 0 ? 'Blaziken' : 'Trainer',
      level: 15,
      score: 241 - index,
      kos: index,
      assists: 5 - index,
      performance: 91 - index,
      damageDealt: 73621 - index,
      damageDealtPct: 32.1,
      damageTaken: 68620 - index,
      damageTakenPct: 24.2,
      healing: 36738 - index,
      healingPct: 41.9,
    }))
  );
}

function matchInput(options = {}) {
  return {
    sourceFingerprint: options.fingerprint ?? 'sha256:match-test-1',
    winner: options.winner ?? 'left',
    teamScores: { left: 241, right: 40 },
    confirmed: options.confirmed ?? true,
    players: options.players ?? rows({ mapped: options.mapped ?? false }),
    rawObservation: { screenType: 'detail', fixture: true },
  };
}

test('match validation requires ten unique side/slot rows and preserves raw decimals', () => {
  const valid = validateMatchPayload(null, matchInput());
  assert.equal(valid.ok, true);
  assert.equal(valid.data.players[0].damageDealtPct, 32.1);

  const duplicate = matchInput({ players: [...rows().slice(0, 9), { ...rows()[9], slot: 1 }] });
  const duplicateResult = validateMatchPayload(null, duplicate);
  assert.equal(duplicateResult.ok, false);
  assert.ok(duplicateResult.errors.some((item) => item.message.includes('重複')));

  const outOfRange = matchInput({ players: rows() });
  outOfRange.players[0].damageDealtPct = 100.1;
  outOfRange.players[0].score = 241.5;
  const outOfRangeResult = validateMatchPayload(null, outOfRange);
  assert.equal(outOfRangeResult.ok, false);
  assert.ok(outOfRangeResult.errors.some((item) => item.field.endsWith('damageDealtPct')));
  assert.ok(outOfRangeResult.errors.some((item) => item.field.endsWith('score')));
  assert.equal(validateMatchPayload(null, null).ok, false);
});

test('UniteAPI compact k/m observations are interpreted server-side without changing raw text', () => {
  const input = matchInput({
    players: rows().map((row, index) => ({
      ...row,
      damageDealt: index === 0 ? '15.2k' : '1.5M',
      damageTaken: '55.0K',
      healing: '1.6k',
      damageDealtPct: '32.1%',
    })),
  });
  const normalized = normalizeMatchObservation(input);
  assert.equal(normalized.players[0].damageDealt, 15200);
  assert.equal(normalized.players[1].damageDealt, 1_500_000);
  assert.equal(normalized.players[0].damageTaken, 55000);
  assert.equal(normalized.players[0].healing, 1600);
  assert.equal(normalized.players[0].damageDealtPct, 32.1);
  assert.equal(input.players[0].damageDealt, '15.2k');
  assert.equal(input.players[0].damageDealtPct, '32.1%');
});

test('match metadata and optional pokemon are validated before persistence', () => {
  const valid = matchInput();
  valid.players[0].pokemon = 'Blaziken';
  assert.equal(validateMatchPayload(null, valid).ok, true);

  const tooLongPokemon = matchInput();
  tooLongPokemon.players[0].pokemon = 'P'.repeat(51);
  const tooLongResult = validateMatchPayload(null, tooLongPokemon);
  assert.equal(tooLongResult.ok, false);
  assert.ok(tooLongResult.errors.some((item) => item.field === 'players[0].pokemon'));

  const invalidPokemon = matchInput();
  invalidPokemon.players[0].pokemon = 123;
  const invalidPokemonResult = validateMatchPayload(null, invalidPokemon);
  assert.equal(invalidPokemonResult.ok, false);
  assert.ok(invalidPokemonResult.errors.some((item) => item.field === 'players[0].pokemon'));

  const invalidObservedAt = matchInput();
  invalidObservedAt.observedAt = 'not-a-date';
  const invalidObservedAtResult = validateMatchPayload(null, invalidObservedAt);
  assert.equal(invalidObservedAtResult.ok, false);
  assert.ok(invalidObservedAtResult.errors.some((item) => item.field === 'observedAt'));

  const invalidSource = matchInput();
  invalidSource.source = 'manual';
  const invalidSourceResult = validateMatchPayload(null, invalidSource);
  assert.equal(invalidSourceResult.ok, false);
  assert.ok(invalidSourceResult.errors.some((item) => item.field === 'source'));

  const validObservedAt = matchInput();
  validObservedAt.observedAt = '2026-08-30T00:00:00.000Z';
  validObservedAt.source = 'ocr';
  assert.equal(validateMatchPayload(null, validObservedAt).ok, true);
});

test('exact-name mapping auto-resolves only one candidate and leaves ambiguity unresolved', () => {
  const db = makeDb(9);
  registerEntry(db, validateEntry({ name: 'Ambiguous' }), { action: 'create' }, {});
  registerEntry(db, validateEntry({ name: 'Ambiguous' }), { action: 'create' }, {});
  const input = matchInput({ players: rows({ names: ['Ambiguous', ...Array.from({ length: 9 }, (_, i) => `MatchPlayer${i + 1}`)] }) });
  const resolved = resolveMatchPlayers(db, input);
  assert.equal(resolved.data.players[0].playerId, null);
  assert.equal(resolved.unresolved.length, 1);
  assert.equal(previewMatch(db, input).players[0].candidates.length, 2);
});

test('save-only persists match rows but does not touch ratings, and fingerprint dedupes', () => {
  const db = makeDb(10);
  const result = saveMatch(db, matchInput({ mapped: true }), { applyRating: false });
  assert.equal(result.duplicate, false);
  assert.equal(result.rated, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM matches').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM match_players').get().count, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id IS NOT NULL').get().count, 0);

  const duplicate = saveMatch(db, matchInput({ mapped: true }), { applyRating: false });
  assert.equal(duplicate.duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM matches').get().count, 1);
});

test('save+rating uses rateTeams, increments games, and records match source on rating history', () => {
  const db = makeDb(10);
  const before = Array.from({ length: 10 }, (_, index) => currentRating(db, index + 1));
  const result = saveMatch(db, matchInput({ mapped: true }), { applyRating: true });
  assert.equal(result.rated, true);
  assert.equal(result.rating.changes.length, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id = ?').get(result.match.id).count, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE is_current = 1').get().count, 10);
  for (let index = 0; index < 10; index += 1) {
    const after = currentRating(db, index + 1);
    assert.equal(after.games, before[index].games + 1);
    assert.equal(after.source, 'match');
    assert.equal(after.match_id, result.match.id);
  }
  const duplicate = saveMatch(db, matchInput({ mapped: true }), { applyRating: true });
  assert.equal(duplicate.duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id = ?').get(result.match.id).count, 10);
});

test('save-only can be upgraded to rating once with the same fingerprint', () => {
  const db = makeDb(10);
  const input = matchInput({ mapped: true, fingerprint: 'sha256:upgrade' });
  const saved = saveMatch(db, input, { applyRating: false });
  const rated = saveMatch(db, input, { applyRating: true });
  assert.equal(saved.match.id, rated.match.id);
  assert.equal(rated.rated, true);
  assert.equal(db.prepare('SELECT rating_updated FROM matches WHERE id = ?').get(saved.match.id).rating_updated, 1);
});

test('rating upgrade uses stored match facts when the same fingerprint payload is tampered', () => {
  const db = makeDb(10);
  const fingerprint = 'sha256:stored-authority';
  const original = matchInput({ mapped: true, fingerprint });
  const saved = saveMatch(db, original, { applyRating: false });
  const storedBefore = JSON.parse(JSON.stringify(saved.match));
  const before = Array.from({ length: 10 }, (_, index) => currentRating(db, index + 1));

  const tampered = matchInput({
    mapped: true,
    fingerprint,
    winner: 'right',
    players: original.players.map((row) => ({
      ...row,
      // These values must not become the rating source during an upgrade.
      score: 99999,
      damageDealt: 99999999,
      side: row.side,
      slot: row.slot,
    })),
  });
  tampered.teamScores = { left: 1, right: 999999 };

  const upgraded = saveMatch(db, tampered, { applyRating: true });
  assert.equal(upgraded.match.id, saved.match.id);
  assert.equal(upgraded.match.winner_side, 'left');
  assert.equal(upgraded.match.left_score, 241);
  assert.equal(upgraded.match.right_score, 40);
  assert.deepEqual(
    upgraded.match.players.map(({ side, slot, score, damage_dealt }) => ({ side, slot, score, damage_dealt })),
    storedBefore.players.map(({ side, slot, score, damage_dealt }) => ({ side, slot, score, damage_dealt }))
  );
  assert.equal(upgraded.rating.changes[0].after.mu > before[0].mu, true);
  assert.equal(upgraded.rating.changes[5].after.mu < before[5].mu, true);
  assert.deepEqual(JSON.parse(JSON.stringify(upgraded.match.players)), storedBefore.players);
});

test('rating upgrade rejects a changed side or slot without mutating stored facts', () => {
  const db = makeDb(10);
  const fingerprint = 'sha256:position-authority';
  const original = matchInput({ mapped: true, fingerprint });
  const saved = saveMatch(db, original, { applyRating: false });
  const tampered = matchInput({ mapped: true, fingerprint });
  tampered.players[0] = { ...tampered.players[0], side: 'right' };

  assert.throws(() => saveMatch(db, tampered, { applyRating: true }), (error) => error.status === 400);
  const current = db.prepare('SELECT * FROM matches WHERE id = ?').get(saved.match.id);
  assert.equal(current.winner_side, 'left');
  assert.equal(current.rating_updated, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id = ?').get(saved.match.id).count, 0);
});

test('match transaction rolls back match and ratings on a persistence error', () => {
  const db = makeDb(10);
  db.exec(`CREATE TRIGGER fail_match_player_insert
    BEFORE INSERT ON match_players WHEN NEW.slot = 3
    BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END`);
  assert.throws(
    () =>
      saveMatch(db, matchInput({ mapped: true, fingerprint: 'sha256:rollback' }), {
        applyRating: true,
      }),
    /fixture persistence failure/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM matches').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM match_players').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id IS NOT NULL').get().count, 0);
});

test('winner/score consistency: winner side must outscore the other side (draw rejected)', () => {
  const consistent = validateMatchPayload(null, matchInput({ winner: 'left' }));
  assert.equal(consistent.ok, true);

  const contradiction = matchInput({ winner: 'left' });
  contradiction.teamScores = { left: 40, right: 241 };
  const contradictionResult = validateMatchPayload(null, contradiction);
  assert.equal(contradictionResult.ok, false);
  assert.ok(contradictionResult.errors.some((item) => item.field === 'winner'));

  const mirror = matchInput({ winner: 'right' });
  mirror.teamScores = { left: 241, right: 40 };
  assert.equal(validateMatchPayload(null, mirror).ok, false);

  const tie = matchInput({ winner: 'left' });
  tie.teamScores = { left: 100, right: 100 };
  const tieResult = validateMatchPayload(null, tie);
  assert.equal(tieResult.ok, false);
  assert.ok(tieResult.errors.some((item) => item.field === 'winner'));

  const db = makeDb(10);
  assert.throws(
    () => saveMatch(db, contradiction, { applyRating: false }),
    (error) => error.status === 400
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM matches').get().count, 0);
});

test('normalizeSide is strict: WIN/LOSE labels are not coerced into a side', () => {
  assert.equal(normalizeSide('left'), 'left');
  assert.equal(normalizeSide('Right'), 'right');
  assert.equal(normalizeSide('team1'), 'left');
  assert.equal(normalizeSide('team2'), 'right');
  assert.equal(normalizeSide('win'), 'win');
  assert.equal(normalizeSide('lose'), 'lose');
  assert.equal(normalizeSide('winner'), 'winner');
  assert.equal(normalizeSide('loser'), 'loser');
  const payload = matchInput({ winner: 'win' });
  assert.equal(validateMatchPayload(null, payload).ok, false);
});

function ratedInputAt({ fingerprint, observedAt, winner, scores }) {
  const input = matchInput({ mapped: true, fingerprint, winner });
  input.teamScores = { ...scores };
  input.observedAt = observedAt;
  return input;
}

function finalRatings(db) {
  const out = new Map();
  for (let index = 1; index <= 10; index += 1) {
    const row = currentRating(db, index);
    out.set(index, { mu: row.mu, sigma: row.sigma, games: row.games });
  }
  return out;
}

function assertSameRatings(actual, expected) {
  assert.equal(actual.size, expected.size);
  for (const [id, want] of expected) {
    const got = actual.get(id);
    assert.ok(Math.abs(got.mu - want.mu) < 1e-9, `player ${id} mu differs`);
    assert.ok(Math.abs(got.sigma - want.sigma) < 1e-9, `player ${id} sigma differs`);
    assert.equal(got.games, want.games);
  }
}

const MATCH_A = {
  fingerprint: 'sha256:replay-a',
  observedAt: '2026-01-10T12:00:00.000Z',
  winner: 'left',
  scores: { left: 241, right: 40 },
};
const MATCH_B = {
  fingerprint: 'sha256:replay-b',
  observedAt: '2026-03-20T12:00:00.000Z',
  winner: 'right',
  scores: { left: 55, right: 300 },
};

test('replay: reverse registration order converges to chronological ratings', () => {
  const chrono = makeDb(10);
  saveMatch(chrono, ratedInputAt(MATCH_A), { applyRating: true });
  saveMatch(chrono, ratedInputAt(MATCH_B), { applyRating: true });
  const expected = finalRatings(chrono);

  const reversed = makeDb(10);
  saveMatch(reversed, ratedInputAt(MATCH_B), { applyRating: true });
  const backfilled = saveMatch(reversed, ratedInputAt(MATCH_A), { applyRating: true });
  assert.equal(backfilled.replay.replayed, 2);
  assertSameRatings(finalRatings(reversed), expected);
  for (const [, rating] of expected) assert.equal(rating.games, 2);
});

test('replay: identical observedAt replays in match-id order, stably', () => {
  const tied = makeDb(10);
  saveMatch(tied, ratedInputAt({ ...MATCH_A, observedAt: '2026-05-01T00:00:00.000Z' }), { applyRating: true });
  saveMatch(tied, ratedInputAt({ ...MATCH_B, observedAt: '2026-05-01T00:00:00.000Z' }), { applyRating: true });
  // id order (A before B) matches the distinct-timestamp chronological chain.
  const chrono = makeDb(10);
  saveMatch(chrono, ratedInputAt(MATCH_A), { applyRating: true });
  saveMatch(chrono, ratedInputAt(MATCH_B), { applyRating: true });
  assertSameRatings(finalRatings(tied), finalRatings(chrono));
  rebuildMatchRatings(tied);
  assertSameRatings(finalRatings(tied), finalRatings(chrono));
});

test('replay: standalone rebuild is idempotent and transaction-safe', () => {
  const db = makeDb(10);
  saveMatch(db, ratedInputAt(MATCH_A), { applyRating: true });
  saveMatch(db, ratedInputAt(MATCH_B), { applyRating: true });
  const expected = finalRatings(db);
  const result = rebuildMatchRatings(db);
  assert.equal(result.replayed, 2);
  assert.deepEqual(result.skipped, []);
  assertSameRatings(finalRatings(db), expected);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE is_current = 1').get().count,
    10
  );
});

test('listMatches sorts by observed_at, not registration order', () => {
  const db = makeDb(10);
  saveMatch(db, ratedInputAt(MATCH_B), { applyRating: false });
  saveMatch(db, ratedInputAt(MATCH_A), { applyRating: false });
  const listed = listMatches(db, 10);
  assert.equal(listed[0].source_fingerprint, MATCH_B.fingerprint);
  assert.equal(listed[1].source_fingerprint, MATCH_A.fingerprint);
});

test('logical duplicates: same fingerprint dedupes, recrop warns and needs confirmation', () => {
  const db = makeDb(10);
  const saved = saveMatch(db, ratedInputAt(MATCH_A), { applyRating: true });
  assert.equal(saved.duplicate, false);

  const preview = previewMatch(db, ratedInputAt({ ...MATCH_A, fingerprint: 'sha256:recrop' }));
  assert.equal(preview.ok, true);
  assert.equal(preview.duplicateCandidates.length, 1);
  assert.equal(preview.duplicateCandidates[0].matchId, saved.match.id);

  assert.throws(
    () => saveMatch(db, ratedInputAt({ ...MATCH_A, fingerprint: 'sha256:recrop' }), { applyRating: true }),
    (error) => error.status === 400 && (error.duplicateCandidates ?? []).length === 1
  );
  const confirmed = saveMatch(
    db,
    { ...ratedInputAt({ ...MATCH_A, fingerprint: 'sha256:recrop' }), allowLogicalDuplicate: true },
    { applyRating: true }
  );
  assert.equal(confirmed.duplicate, false);
  assert.equal(confirmed.rated, true);

  const otherRoster = ratedInputAt({
    fingerprint: 'sha256:other',
    observedAt: '2026-06-01T00:00:00.000Z',
    winner: 'left',
    scores: { left: 241, right: 40 },
  });
  otherRoster.players[0] = { ...otherRoster.players[0], name: 'TotallyDifferentName' };
  assert.equal(findLogicalDuplicateMatches(db, validateMatchPayload(db, otherRoster).data).length, 0);
});
