import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { createApp } from '../app/index.js';
import { validateEntry } from '../core/validation.js';
import {
  editPlayerProfile,
  getPlayer,
  playerDeleteSummary,
  registerEntry,
} from '../core/player-service.js';
import { externalStatsHistory } from '../core/external-stats.js';

function addPlayer(db, name, extra = {}) {
  return registerEntry(
    db,
    validateEntry({ name, ...extra }),
    { action: 'create' },
    { source: 'manual' }
  ).player;
}

async function startTestServer(db) {
  const { app } = createApp({ db });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('editPlayerProfileはidentityと最新snapshotだけを訂正しsample数を増やさない', () => {
  const db = openDatabase(':memory:');
  const player = addPlayer(db, 'Before', { rank: 'Master', rank_points: 500, battles: 10 });
  registerEntry(
    db,
    validateEntry({ name: 'Before', rank: 'Master', rank_points: 600, battles: 20 }),
    { action: 'update', playerId: player.id },
    { source: 'ocr' }
  );

  editPlayerProfile(
    db,
    player.id,
    validateEntry({
      name: 'After',
      discord_user_id: '123456789012345678',
      uid: '#ABC12',
      main_role: 'Defender',
      rank: 'Legend',
      rank_points: 1200,
      win_rate: 55.5,
      battles: 25,
    })
  );

  const history = externalStatsHistory(db, player.id);
  assert.equal(history.length, 2);
  assert.equal(history[0].rating, 500);
  assert.equal(history[1].rating, 1200);
  assert.equal(history[1].rank, 'Legend');
  assert.equal(history[1].source, 'ocr');
  assert.deepEqual(
    { name: getPlayer(db, player.id).unite_name, role: getPlayer(db, player.id).main_role },
    { name: 'After', role: 'Defender' }
  );
});

test('editPlayerProfileはsnapshot未登録時だけmanual snapshotを1件作る', () => {
  const db = openDatabase(':memory:');
  const player = addPlayer(db, 'NoStats');
  assert.equal(externalStatsHistory(db, player.id).length, 0);
  editPlayerProfile(
    db,
    player.id,
    validateEntry({ name: 'NoStats', rank: 'Ultra', rank_class: 5, battles: 4 })
  );
  const history = externalStatsHistory(db, player.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].source, 'manual');
});

test('管理画面editは既存peakより低い訂正を許すがcurrent未満はvalidationで拒否する', () => {
  const db = openDatabase(':memory:');
  const player = addPlayer(db, 'PeakCorrection', {
    rank: 'Ultra', rank_class: 5,
    peak_rank: 'Legend', peak_rank_points: 3004,
  });
  const correction = validateEntry({
    name: 'PeakCorrection',
    rank: 'Ultra', rank_class: 5,
    peak_rank: 'Master', peak_rank_points: 500,
  });
  assert.equal(correction.ok, true);
  editPlayerProfile(db, player.id, correction);
  assert.equal(externalStatsHistory(db, player.id).at(-1).peak_rank, 'Master');

  const invalid = validateEntry({
    name: 'PeakCorrection',
    rank: 'Ultra', rank_class: 1,
    peak_rank: 'Ultra', peak_rank_class: 2,
  });
  assert.equal(invalid.ok, false);
});

test('player edit/delete HTTP routesはprefill・PRG・確認画面・cascadeを提供する', async (t) => {
  const db = openDatabase(':memory:');
  const player = addPlayer(db, 'WebEdit', {
    rank: 'Master',
    rank_points: 700,
    discord_user_id: '223456789012345678',
    win_rate: 55,
    battles: 100,
    wins: 55,
    losses: 45,
    mvp_rate: 12,
    mvps: 12,
    knockouts: 345,
    score: 6789,
    streak_current: 3,
    streak_loss: 0,
    streak_best: 9,
    guild: 'Guild<&',
    favorite_pokemon: 'Pikachu',
  });
  addPlayer(db, 'Collision', { discord_user_id: '323456789012345678' });
  const { server, baseUrl } = await startTestServer(db);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const detail = await fetch(`${baseUrl}/players/${player.id}`);
  const detailHtml = await detail.text();
  assert.equal(detail.status, 200);
  assert.match(detailHtml, new RegExp(`/players/${player.id}/edit`));
  assert.match(detailHtml, new RegExp(`/players/${player.id}/delete`));
  assert.match(detailHtml, /詳細戦績/);
  assert.match(detailHtml, /6,789/);
  assert.match(detailHtml, /Guild&lt;&amp;/);
  assert.doesNotMatch(detailHtml, /Guild<&/);

  const list = await fetch(`${baseUrl}/players`);
  const listHtml = await list.text();
  assert.equal(list.status, 200);
  assert.match(listHtml, /UniteX Rate/);
  assert.match(listHtml, /rank-badge rank-master/);
  assert.match(listHtml, /連携済み/);
  assert.doesNotMatch(listHtml, /223456789012345678/);

  const edit = await fetch(`${baseUrl}/players/${player.id}/edit`);
  const editHtml = await edit.text();
  assert.equal(edit.status, 200);
  assert.match(editHtml, /value="WebEdit"/);
  assert.match(editHtml, /value="700"/);
  assert.match(editHtml, /name="peak_rank"/);
  assert.match(editHtml, /<legend>基本情報<\/legend>/);
  assert.match(editHtml, /<legend>現在ランク<\/legend>/);
  assert.match(editHtml, /<legend>全シーズン最高ランク<\/legend>/);
  assert.match(editHtml, /<legend>戦績<\/legend>/);
  assert.match(editHtml, /name="favorite_pokemon"[^>]*value="Pikachu"/);

  const collision = await fetch(`${baseUrl}/players/${player.id}/edit`, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({
      name: 'WebEdit',
      discord_user_id: '323456789012345678',
      rank: 'Master',
      rank_points: '700',
    }),
  });
  assert.equal(collision.status, 400);
  assert.match(await collision.text(), /別のプレイヤーに登録されています/);

  const saved = await fetch(`${baseUrl}/players/${player.id}/edit`, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({
      name: 'WebEdited',
      discord_user_id: '223456789012345678',
      rank: 'Legend',
      rank_points: '1300',
      peak_rank: 'Legend',
      peak_rank_points: '3004',
      win_rate: '51.2',
      battles: '800',
      wins: '410',
      losses: '390',
      mvp_rate: '10',
      mvps: '80',
      knockouts: '900',
      score: '123456',
      streak_current: '4',
      streak_loss: '0',
      streak_best: '12',
      guild: 'New Guild',
      favorite_pokemon: 'Mew',
      main_role: 'Supporter',
    }),
  });
  assert.equal(saved.status, 302);
  assert.equal(saved.headers.get('location'), `/players/${player.id}`);
  assert.equal(getPlayer(db, player.id).unite_name, 'WebEdited');
  assert.equal(externalStatsHistory(db, player.id).length, 1);
  assert.equal(externalStatsHistory(db, player.id)[0].peak_rank_points, 3004);
  assert.deepEqual(
    {
      wins: externalStatsHistory(db, player.id)[0].wins,
      losses: externalStatsHistory(db, player.id)[0].losses,
      score: externalStatsHistory(db, player.id)[0].score,
      guild: externalStatsHistory(db, player.id)[0].guild,
      favorite: externalStatsHistory(db, player.id)[0].favorite_pokemon,
    },
    { wins: 410, losses: 390, score: 123456, guild: 'New Guild', favorite: 'Mew' }
  );

  const confirmation = await fetch(`${baseUrl}/players/${player.id}/delete`);
  const confirmationHtml = await confirmation.text();
  assert.equal(confirmation.status, 200);
  assert.match(confirmationHtml, /WebEdited/);
  assert.match(confirmationHtml, /External Stats 1件/);
  assert.match(confirmationHtml, /Rating 1件/);

  const removed = await fetch(`${baseUrl}/players/${player.id}/delete`, {
    method: 'POST',
    redirect: 'manual',
  });
  assert.equal(removed.status, 302);
  assert.equal(removed.headers.get('location'), '/players');
  assert.equal(getPlayer(db, player.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM external_stats WHERE player_id = ?').get(player.id).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE player_id = ?').get(player.id).count, 0);
  assert.equal(playerDeleteSummary(db, player.id), null);

  assert.equal((await fetch(`${baseUrl}/players/${player.id}/edit`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/players/${player.id}/delete`)).status, 404);
});
