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
