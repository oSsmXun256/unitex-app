import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { findPlayerCandidates } from '../core/external-stats.js';
import { linkDiscordUser, registerEntry } from '../core/player-service.js';
import { buildPreview, registerPlayers } from '../app/routes/api.js';

function db() {
  return openDatabase(':memory:');
}

function create(database, name, extra = {}, meta = {}) {
  return registerEntry(database, validateEntry({ name, ...extra }), { action: 'create' }, meta);
}

test('OCR exact-nameはserver authorityで既存playerへappendし、同fingerprintだけskipする', () => {
  const database = db();
  const first = create(database, 'AppendMe', { rank: 'Master', rating: 1000 }, {
    source: 'manual',
    fingerprint: 'old-fp',
  });
  const before = database.prepare('SELECT * FROM external_stats WHERE player_id = ?').get(first.player.id);
  const preview = buildPreview(database, {
    source: 'ocr',
    entries: [{ index: 0, data: { name: 'AppendMe', rank: 'Legend', rating: 1400 }, resolution: { action: 'create' } }],
  });
  assert.equal(preview.source, 'ocr');
  assert.deepEqual(preview.entries[0].ocrResolution, { action: 'update', playerId: first.player.id, reason: 'exact-name' });

  const appended = registerPlayers(database, {
    source: 'ocr',
    entries: [{
      index: 0,
      data: { name: 'AppendMe', rank: 'Legend', rating: 1400 },
      resolution: { action: 'create' },
      meta: { fingerprint: 'new-fp' },
    }],
  });
  assert.equal(appended.failed.length, 0);
  assert.equal(appended.registered[0].created, false);
  assert.equal(database.prepare('SELECT COUNT(*) AS c FROM players').get().c, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS c FROM external_stats WHERE player_id = ?').get(first.player.id).c, 2);
  const latest = database.prepare('SELECT * FROM external_stats WHERE player_id = ? ORDER BY id DESC LIMIT 1').get(first.player.id);
  assert.equal(before.rating, 1000);
  assert.equal(latest.rating, 1400);

  const duplicate = registerPlayers(database, {
    source: 'ocr',
    entries: [{
      index: 0,
      data: { name: 'AppendMe', rank: 'Legend', rating: 1400 },
      resolution: { action: 'create' },
      meta: { fingerprint: 'new-fp' },
    }],
  });
  assert.equal(duplicate.failed.length, 0);
  assert.equal(duplicate.registered[0].skippedExternalStats, true);
  assert.equal(database.prepare('SELECT COUNT(*) AS c FROM external_stats WHERE player_id = ?').get(first.player.id).c, 2);
});

test('manual exact-nameのcreate仕様は維持し、OCR exact複数は曖昧として拒否する', () => {
  const database = db();
  const first = create(database, 'SameName', { rank: 'Master', rating: 1000 });
  const preview = buildPreview(database, {
    source: 'manual',
    entries: [{ index: 0, data: { name: 'SameName', rank: 'Legend', rating: 1200 } }],
  });
  assert.deepEqual(preview.entries[0].suggestedResolution, {
    action: 'update',
    playerId: first.player.id,
  });
  const manual = registerPlayers(database, {
    source: 'manual',
    entries: [{ index: 0, data: { name: 'SameName', rank: 'Legend', rating: 1200 }, resolution: { action: 'create' } }],
  });
  assert.equal(manual.failed.length, 0);
  assert.equal(manual.registered[0].created, true);
  assert.equal(database.prepare('SELECT COUNT(*) AS c FROM players').get().c, 2);

  const candidates = findPlayerCandidates(database, { name: 'SameName' });
  assert.equal(candidates.filter((candidate) => candidate.matchTypes.includes('exact-name')).length, 2);
  const ocr = registerPlayers(database, {
    source: 'ocr',
    entries: [{ index: 0, data: { name: 'SameName', rank: 'Legend', rating: 1300 }, resolution: { action: 'create' } }],
  });
  assert.equal(ocr.registered.length, 0);
  assert.match(ocr.failed[0].message, /完全一致名が複数/);
  assert.equal(database.prepare('SELECT COUNT(*) AS c FROM players').get().c, 2);
  assert.equal(first.player.unite_name, 'SameName');
});

test('OCR exact更新でも別playerのDiscord/UID collisionは拒否する', () => {
  const database = db();
  create(database, 'ExactTarget');
  const other = create(database, 'Other');
  linkDiscordUser(database, other.player.id, '900000000000000101');
  const result = registerPlayers(database, {
    source: 'ocr',
    entries: [{
      index: 0,
      data: { name: 'ExactTarget', discordUserId: '900000000000000101', rank: 'Master', rating: 500 },
      resolution: { action: 'create' },
    }],
  });
  assert.equal(result.registered.length, 0);
  assert.match(result.failed[0].message, /衝突/);
});
