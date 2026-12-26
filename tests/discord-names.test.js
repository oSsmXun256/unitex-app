import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { registerEntry } from '../core/player-service.js';
import { cacheDiscordName, discordDisplayName, syncDiscordNames } from '../core/discord-names.js';

test('Discord表示名はサーバー表示名を優先し、fallbackも扱う', () => {
  assert.equal(discordDisplayName({ displayName: 'ServerName', user: { username: 'user' } }), 'ServerName');
  assert.equal(discordDisplayName({ user: { displayName: 'GlobalName', username: 'user' } }), 'GlobalName');
  assert.equal(discordDisplayName({ user: { username: 'user' } }), 'user');
  assert.equal(discordDisplayName(null), null);
});

test('Bot経由のDiscord名同期はIDに紐づくplayersへキャッシュする', async () => {
  const db = openDatabase(':memory:');
  const created = registerEntry(
    db,
    validateEntry({ name: 'UniteName', discordUserId: '200000000000000001' }),
    { action: 'create' },
    {}
  );
  const calls = [];
  const updated = await syncDiscordNames(
    db,
    { members: { fetch: async (id) => { calls.push(id); return { displayName: 'DiscordName' }; } } },
    { warn() {} }
  );

  assert.equal(updated, 1);
  assert.deepEqual(calls, ['200000000000000001']);
  assert.equal(db.prepare('SELECT discord_name FROM players WHERE id = ?').get(created.player.id).discord_name, 'DiscordName');
  assert.equal(cacheDiscordName(db, '200000000000000001', 'DiscordName'), false);
  db.close();
});

test('メンバー取得失敗時は以前の名前を保ち、他のメンバーの同期を続ける', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const unavailable = '200000000000000011';
  const available = '200000000000000012';
  for (const [id, name] of [[unavailable, 'First'], [available, 'Second']]) {
    registerEntry(db, validateEntry({ name, discordUserId: id }), { action: 'create' }, {});
  }
  cacheDiscordName(db, unavailable, 'Cached');
  const lookups = [];
  const warnings = [];
  const updated = await syncDiscordNames(db, { members: { async fetch(id) {
    lookups.push(id);
    if (id === unavailable) throw new Error('offline fixture: unavailable');
    return { displayName: 'Fresh' };
  } } }, { warn: message => warnings.push(message) });

  assert.deepEqual(lookups.sort(), [unavailable, available]);
  assert.equal(updated, 1);
  const read = db.prepare('SELECT discord_name FROM players WHERE discord_user_id = ?');
  assert.equal(read.get(unavailable).discord_name, 'Cached');
  assert.equal(read.get(available).discord_name, 'Fresh');
  assert.equal(warnings.length, 1);
});
