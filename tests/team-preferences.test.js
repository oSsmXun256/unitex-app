import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { registerEntry } from '../core/player-service.js';
import { balanceRegisteredPlayers } from '../app/routes/api.js';
import { buildTeams } from '../core/team-builder.js';
import { createApp } from '../app/index.js';

function roster(count = 10, withPreferences = false) {
  const lanes = ['top', 'top', 'central', 'bottom', 'bottom'];
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `PreferencePlayer${index + 1}`,
    mu: 25,
    sigma: 4,
    ...(withPreferences
      ? { preferences: { firstLane: lanes[Math.floor(index / 2)] } }
      : {}),
  }));
}

function addPlayers(count, role = null) {
  const db = openDatabase(':memory:');
  for (let index = 0; index < count; index += 1) {
    registerEntry(
      db,
      validateEntry({ name: `RegisteredPlayer${index + 1}`, ...(role ? { role } : {}) }),
      { action: 'create' },
      {}
    );
  }
  return db;
}

function teamLaneCounts(team) {
  return team.players.reduce(
    (counts, player) => {
      counts[player.assignedLane] = (counts[player.assignedLane] ?? 0) + 1;
      return counts;
    },
    {}
  );
}

test('5人チームは公平性同等解の中でlane希望を決定論的に選び容量を守る', () => {
  const base = buildTeams(roster(), { teamCount: 2 });
  const preferred = buildTeams(roster(10, true), { teamCount: 2 });

  assert.equal(base.overall.worstPairDeviation, 0);
  assert.equal(base.overall.lanePreference, null);
  assert.ok(base.teams.every((team) => team.lanePreference === null));
  assert.equal(preferred.overall.worstPairDeviation, 0);
  assert.equal(preferred.overall.lanePreference.matched, 10);
  assert.equal(preferred.overall.lanePreference.total, 10);
  assert.equal(preferred.overall.lanePreference.penalty, 0);
  assert.notDeepEqual(
    base.teams.map((team) => team.players.map((player) => player.id).sort((a, b) => a - b)),
    preferred.teams.map((team) => team.players.map((player) => player.id).sort((a, b) => a - b))
  );

  for (const team of preferred.teams) {
    assert.deepEqual(teamLaneCounts(team), { top: 2, central: 1, bottom: 2 });
    assert.equal(team.lanePreference.matched, 5);
    assert.ok(team.players.every((player) => player.assignedLane));
  }

  const repeated = buildTeams(roster(10, true), { teamCount: 2 });
  assert.deepEqual(
    repeated.teams.map((team) => team.players.map((player) => ({ id: player.id, lane: player.assignedLane }))),
    preferred.teams.map((team) => team.players.map((player) => ({ id: player.id, lane: player.assignedLane })))
  );
});

test('5人以外のチームサイズではlane最適化を適用しない', () => {
  const result = buildTeams(roster(6, true), { teamCount: 2 });
  assert.equal(result.overall.lanePreference, null);
  assert.ok(result.teams.every((team) => team.players.every((player) => player.assignedLane === null)));
});

test('lane希望の分母は希望入力者だけで、おまかせだけの結果はsummaryを持たない', () => {
  const partial = roster().map((player, index) =>
    index < 2 ? { ...player, preferences: { firstLane: 'top' } } : player
  );
  const result = buildTeams(partial, { teamCount: 2 });
  assert.equal(result.overall.lanePreference.total, 2);
  assert.equal(result.overall.lanePreference.requested, 2);
  assert.equal(result.overall.lanePreference.matched, 2);

  const openOnly = buildTeams(roster(), { teamCount: 2 });
  assert.equal(openOnly.overall.lanePreference, null);
});

test('APIのpreferencesは既存body互換でrole overrideをcoreへ渡す', () => {
  const db = addPlayers(4, 'Attacker');
  const result = balanceRegisteredPlayers(db, {
    playerIds: [1, 2, 3, 4],
    teamCount: 2,
    preferences: {
      1: { firstLane: 'top', role: 'Defender' },
      2: { firstLane: 'bottom', role: '' },
    },
  });
  const byId = new Map(result.teams.flatMap((team) => team.players.map((player) => [player.id, player])));
  assert.equal(byId.get(1).role, 'Defender');
  assert.equal(byId.get(2).role, null);
  assert.equal(byId.get(3).role, 'Attacker');
  assert.equal(byId.get(4).role, 'Attacker');

  const oldBody = balanceRegisteredPlayers(db, { playerIds: [1, 2, 3, 4], teamCount: 2 });
  assert.equal(oldBody.teams.length, 2);
  assert.equal(oldBody.teams.reduce((sum, team) => sum + team.players.length, 0), 4);
});

test('APIは無効なlane/role、未選択playerのpreferencesを400相当のErrorにする', () => {
  const db = addPlayers(2);
  for (const preferences of [
    { 1: { firstLane: 'middle' } },
    { 1: { role: 'Tank' } },
    { 99: { firstLane: 'top' } },
    { 1: { firstLane: 'top', secondLane: 'top' } },
    { 1: { primaryLane: 'top' } },
  ]) {
    assert.throws(
      () => balanceRegisteredPlayers(db, { playerIds: [1, 2], preferences }),
      /preferences/
    );
  }
});

test('team balance HTTP APIは無効なenumを400で拒否する', async () => {
  const db = addPlayers(2);
  const { app } = createApp({ db });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/teams/balance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerIds: [1, 2], preferences: { 1: { role: 'Tank' } } }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /role|Role/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
