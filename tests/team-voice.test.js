import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { createApp } from '../app/index.js';
import {
  createDiscordVoiceMover,
  parseDiscordVoiceConfig,
  validateDiscordConfigDocument,
} from '../core/discord-voice.js';
import { validateEntry } from '../core/validation.js';
import { registerEntry } from '../core/player-service.js';
import {
  startTemporaryMatches,
  validateTemporaryMatchRequest,
} from '../core/team-voice-service.js';
import { cleanupTemporaryVoiceChannel } from '../bot/index.js';

const CONFIG = { DISCORD_TOKEN: 'test-token-never-returned' };
const CONFIG_DOCUMENT = {
  discord: {
    guildId: '100000000000000001',
    lobbyVoiceChannelId: '100000000000000002',
    temporaryVoiceCategoryId: '100000000000000003',
  },
};
const LOBBY_CHANNEL_ID = CONFIG_DOCUMENT.discord.lobbyVoiceChannelId;
const OTHER_CHANNEL_ID = '100000000000000004';
const USER_IDS = [
  '200000000000000001',
  '200000000000000002',
  '200000000000000003',
  '200000000000000004',
  '200000000000000005',
];

function makeDb(discordIndexes = []) {
  const db = openDatabase(':memory:');
  for (let index = 0; index < 5; index += 1) {
    registerEntry(
      db,
      validateEntry({
        name: `VoicePlayer${index + 1}`,
        ...(discordIndexes.includes(index) ? { discordUserId: USER_IDS[index] } : {}),
      }),
      { action: 'create' },
      {}
    );
  }
  return db;
}

function lobbyStates(indexes) {
  return new Map(indexes.map((index) => [USER_IDS[index], { channel_id: LOBBY_CHANNEL_ID }]));
}

function temporaryMover({ states = new Map(), stateSequences = new Map() } = {}) {
  const calls = [];
  let nextChannel = 10;
  return {
    lobbyChannelId: LOBBY_CHANNEL_ID,
    calls,
    async getVoiceState(discordUserId) {
      calls.push(['get', discordUserId]);
      if (stateSequences.has(discordUserId)) {
        return stateSequences.get(discordUserId).shift() ?? null;
      }
      return states.get(discordUserId) ?? null;
    },
    async createTeamChannel(name) {
      calls.push(['create', name]);
      return {
        id: `3000000000000000${String(nextChannel++).padStart(2, '0')}`,
        name,
      };
    },
    async moveMember(discordUserId, channelId) {
      calls.push(['move', discordUserId, channelId]);
    },
    async deleteChannel(channelId) {
      calls.push(['delete', channelId]);
    },
  };
}

async function startServer(db, voiceMover) {
  const { app } = createApp({ db, voiceMover });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('Discord VC設定はsecretとtracked config.jsonをstrict検証する', () => {
  assert.deepEqual(parseDiscordVoiceConfig(CONFIG, CONFIG_DOCUMENT), {
    token: CONFIG.DISCORD_TOKEN,
    guildId: CONFIG_DOCUMENT.discord.guildId,
    lobbyChannelId: CONFIG_DOCUMENT.discord.lobbyVoiceChannelId,
    temporaryVoiceCategoryId: CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
  });
  assert.throws(() => parseDiscordVoiceConfig({}, CONFIG_DOCUMENT), /DISCORD_TOKEN/);
  assert.throws(
    () => validateDiscordConfigDocument({ ...CONFIG_DOCUMENT, extra: true }),
    /未対応/
  );
  assert.throws(
    () => validateDiscordConfigDocument({ discord: { ...CONFIG_DOCUMENT.discord, guildId: 123 } }),
    /ID形式/
  );
  assert.throws(
    () => validateDiscordConfigDocument({
      discord: {
        ...CONFIG_DOCUMENT.discord,
        lobbyVoiceChannelId: CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
      },
    }),
    /異なる/
  );
});

test('REST voice moverはconfig.jsonのguild/categoryだけを使いdynamic channelを作成する', async () => {
  const calls = [];
  const rest = {
    async get(route) {
      calls.push(['get', route]);
      return { channel_id: LOBBY_CHANNEL_ID };
    },
    async post(route, options) {
      calls.push(['post', route, options]);
      return { id: '100000000000000005', name: 'unitex-match-test' };
    },
    async patch(route, options) {
      calls.push(['patch', route, options]);
      return {};
    },
    async delete(route) {
      calls.push(['delete', route]);
      return {};
    },
  };
  const mover = createDiscordVoiceMover(CONFIG, rest, CONFIG_DOCUMENT);
  assert.deepEqual(await mover.getVoiceState(USER_IDS[0]), { channel_id: LOBBY_CHANNEL_ID });
  const channel = await mover.createTeamChannel('UniteX Match 1 Team 1');
  await mover.moveMember(USER_IDS[0], channel.id);
  await mover.deleteChannel(channel.id);
  assert.deepEqual(calls, [
    ['get', `/guilds/${CONFIG_DOCUMENT.discord.guildId}/voice-states/${USER_IDS[0]}`],
    [
      'post',
      `/guilds/${CONFIG_DOCUMENT.discord.guildId}/channels`,
      {
        body: {
          name: 'unitex-match-UniteX-Match-1-Team-1',
          type: 2,
          parent_id: CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
        },
      },
    ],
    [
      'patch',
      `/guilds/${CONFIG_DOCUMENT.discord.guildId}/members/${USER_IDS[0]}`,
      { body: { channel_id: channel.id } },
    ],
    ['delete', `/channels/${channel.id}`],
  ]);
});

test('dynamic VCは選択したdisjoint pairingごとに2本作成し、複数試合へLobby参加者を移動する', async () => {
  const db = makeDb([0, 1, 2, 3]);
  const mover = temporaryMover({ states: lobbyStates([0, 1, 2, 3]) });
  const result = await startTemporaryMatches(
    db,
    { teams: [[1], [2], [3], [4]], pairings: [[0, 1], [2, 3]] },
    mover
  );

  assert.equal(result.ok, true);
  assert.equal(result.matches.length, 2);
  assert.equal(result.matches.reduce((sum, match) => sum + match.channels.length, 0), 4);
  assert.deepEqual(result.moved.map(({ playerId }) => playerId), [1, 2, 3, 4]);
  assert.equal(mover.calls.filter(([kind]) => kind === 'create').length, 4);
  assert.equal(mover.calls.filter(([kind]) => kind === 'delete').length, 0);
});

test('dynamic VCは未選択Teamを完全に無視し、未知playerや重複リンクで開始を妨げない', async () => {
  const db = makeDb([0, 1]);
  const mover = temporaryMover({ states: lobbyStates([0, 1]) });
  const result = await startTemporaryMatches(
    db,
    { teams: [[1], [2], [999, 999]], pairings: [[0, 1]] },
    mover
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.moved.map(({ playerId }) => playerId), [1, 2]);
  assert.equal(result.skipped.length, 0);
  assert.equal(result.failed.length, 0);
  assert.equal(mover.calls.some((call) => call[1] === '999'), false);
  assert.equal(mover.calls.filter(([kind]) => kind === 'create').length, 2);
});

test('dynamic VCはmove直前にLobbyを再確認し、誰も移せない空VCを後始末する', async () => {
  const db = makeDb([0, 1]);
  const lobby = { channel_id: LOBBY_CHANNEL_ID };
  const mover = temporaryMover({
    states: lobbyStates([1]),
    stateSequences: new Map([[USER_IDS[0], [lobby, { channel_id: OTHER_CHANNEL_ID }]]]),
  });
  const result = await startTemporaryMatches(db, { teams: [[1], [2]], pairings: [[0, 1]] }, mover);

  assert.equal(result.ok, true);
  assert.deepEqual(result.moved.map(({ playerId }) => playerId), [2]);
  assert.deepEqual(result.skipped.map(({ playerId, reason }) => ({ playerId, reason })), [
    { playerId: 1, reason: 'not-in-lobby' },
  ]);
  assert.equal(mover.calls.filter(([kind]) => kind === 'delete').length, 1);
  assert.equal(result.matches[0].channels.filter((channel) => channel.deleted).length, 1);
});

test('dynamic VCはpairingの重複・未指定・クライアント側Discord設定を拒否する', () => {
  for (const body of [
    { teams: [[1], [2], [3]], pairings: [[0, 1], [1, 2]] },
    { teams: [[1], [2]], pairings: [] },
    { teams: [[1], [2]], pairings: [[0, 2]] },
    { teams: [[1], [2]], pairings: [[0, 1]], channelId: OTHER_CHANNEL_ID },
  ]) {
    assert.throws(() => validateTemporaryMatchRequest(body), (error) => error.status === 400);
  }
});

test('新しい/teams/startはvoiceMover injectionでdynamic VC APIを検証できる', async () => {
  const db = makeDb([0, 1]);
  const mover = temporaryMover({ states: lobbyStates([0, 1]) });
  const { server, baseUrl } = await startServer(db, mover);
  try {
    const response = await fetch(`${baseUrl}/api/teams/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teams: [[1], [2]], pairings: [[0, 1]] }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.moved.map((item) => item.playerId), [1, 2]);
    assert.equal(payload.matches.length, 1);
    assert.equal(payload.matches[0].channels.length, 2);

    const invalid = await fetch(`${baseUrl}/api/teams/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teams: [[1], [1]], pairings: [[0, 1]] }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Botの空VC削除はUniteX prefix・一時カテゴリー・空状態が揃った場合だけ実行する', async () => {
  const deleted = [];
  const logger = { error() {} };
  const channel = {
    type: 2,
    parentId: CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
    name: 'unitex-match-1-team-1',
    members: new Map(),
    async delete(reason) {
      deleted.push(reason);
    },
  };
  assert.equal(
    await cleanupTemporaryVoiceChannel(
      channel,
      CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
      logger
    ),
    true
  );
  assert.equal(deleted.length, 1);
  channel.members.set('member', {});
  assert.equal(
    await cleanupTemporaryVoiceChannel(
      channel,
      CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
      logger
    ),
    false
  );
  assert.equal(deleted.length, 1);
  channel.members.clear();
  channel.name = 'unrelated-room';
  assert.equal(
    await cleanupTemporaryVoiceChannel(
      channel,
      CONFIG_DOCUMENT.discord.temporaryVoiceCategoryId,
      logger
    ),
    false
  );
  assert.equal(deleted.length, 1);
});
