import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { linkDiscordUser, registerEntry } from '../core/player-service.js';
import * as linkPanel from '../bot/commands/link-panel.js';
import * as statsCommand from '../bot/commands/stats.js';
import { commands } from '../bot/commands/index.js';

function makeDb() {
  return openDatabase(':memory:');
}

function create(db, name, extra = {}) {
  return registerEntry(db, validateEntry({ name, ...extra }), { action: 'create' }, {});
}

function interaction(userId = '900000000000000001', name = '') {
  const replies = [];
  const updates = [];
  const sent = [];
  const state = { replies, updates, sent, modal: null, release: null };
  const value = {
    user: { id: userId, username: 'tester' },
    channel: {
      async send(payload) {
        sent.push(payload);
        return payload;
      },
    },
    fields: { getTextInputValue: () => name },
    async reply(payload) {
      replies.push(payload);
    },
    async update(payload) {
      updates.push(payload);
    },
    async showModal(modal) {
      state.modal = modal;
    },
  };
  value.state = state;
  return value;
}

test('コマンド登録は連携パネル/statsの2つで、連携パネルは公開投稿後にephemeral ackする', async () => {
  assert.deepEqual(commands.map((command) => command.data.name).sort(), ['stats', '連携パネル']);
  const i = interaction();
  await linkPanel.execute(i);
  assert.equal(i.state.sent.length, 1);
  assert.equal(i.state.sent[0].components[0].components[0].data.custom_id, linkPanel.LINK_PANEL_OPEN_ID);
  assert.equal(i.state.replies[0].ephemeral, true);
  assert.equal(i.data, undefined);
  assert.equal(linkPanel.data.toJSON().default_member_permissions, '32');
});

test('連携パネルbuttonはmodalを表示し、0/複数/1 exactを安全に分岐する', async () => {
  const db = makeDb();
  create(db, 'OnlyOne');
  create(db, 'Duplicate');
  create(db, 'Duplicate');
  const ctx = { db, linkStore: new Map() };

  const modalInteraction = interaction('u1');
  await linkPanel.showLinkModal(modalInteraction);
  assert.equal(modalInteraction.state.modal.data.custom_id, linkPanel.LINK_PANEL_MODAL_ID);

  const missing = interaction('u1', 'Missing');
  await linkPanel.handleLinkModal(missing, ctx);
  assert.equal(missing.state.replies[0].ephemeral, true);

  const ambiguous = interaction('u1', 'Duplicate');
  await linkPanel.handleLinkModal(ambiguous, ctx);
  assert.match(ambiguous.state.replies[0].content, /複数/);

  const ready = interaction('u1', 'OnlyOne');
  await linkPanel.handleLinkModal(ready, ctx);
  assert.equal(ctx.linkStore.size, 1);
  assert.equal(ready.state.replies[0].ephemeral, true);
  assert.equal(ready.state.replies[0].components[0].components.length, 2);
});

test('confirm/cancelは本人・期限・phaseを検証し、target横取りとrequester別player連携を拒否する', async () => {
  const db = makeDb();
  const target = create(db, 'Target', { rank: 'Master', rating: 1200 });
  const other = create(db, 'Other');
  const ctx = { db, linkStore: new Map() };

  const ready = interaction('u1', 'Target');
  await linkPanel.handleLinkModal(ready, ctx);
  const token = [...ctx.linkStore.keys()][0];
  const stranger = interaction('u2');
  await linkPanel.handleLinkConfirm(stranger, ctx, token);
  assert.match(stranger.state.replies[0].content, /本人/);
  assert.ok(ctx.linkStore.has(token));

  const expired = interaction('u1');
  ctx.linkStore.get(token).expiresAt = Date.now() - 1;
  await linkPanel.handleLinkConfirm(expired, ctx, token);
  assert.equal(ctx.linkStore.has(token), false);

  const targetAlready = create(db, 'Already');
  linkDiscordUser(db, targetAlready.player.id, 'u-other');
  const targetCtx = { db, linkStore: new Map() };
  const targetModal = interaction('u3', 'Already');
  await linkPanel.handleLinkModal(targetModal, targetCtx);
  const targetToken = [...targetCtx.linkStore.keys()][0];
  const targetConfirm = interaction('u3');
  await linkPanel.handleLinkConfirm(targetConfirm, targetCtx, targetToken);
  assert.match(targetConfirm.state.replies[0].content, /別のDiscord/);
  assert.equal(targetCtx.linkStore.get(targetToken).phase, 'ready');

  linkDiscordUser(db, other.player.id, 'u4');
  const requesterCtx = { db, linkStore: new Map() };
  const requesterModal = interaction('u4', 'Target');
  await linkPanel.handleLinkModal(requesterModal, requesterCtx);
  const requesterToken = [...requesterCtx.linkStore.keys()][0];
  const requesterConfirm = interaction('u4');
  await linkPanel.handleLinkConfirm(requesterConfirm, requesterCtx, requesterToken);
  assert.match(requesterConfirm.state.replies[0].content, /既に/);
  assert.equal(requesterCtx.linkStore.get(requesterToken).phase, 'ready');

  const cancelCtx = { db, linkStore: new Map() };
  const cancelModal = interaction('u5', 'Target');
  await linkPanel.handleLinkModal(cancelModal, cancelCtx);
  const cancelToken = [...cancelCtx.linkStore.keys()][0];
  const cancel = interaction('u5');
  await linkPanel.handleLinkCancel(cancel, cancelCtx, cancelToken);
  assert.equal(cancelCtx.linkStore.size, 0);
  assert.match(cancel.state.updates[0].content, /キャンセル/);

  const successCtx = { db, linkStore: new Map() };
  const successModal = interaction('u6', 'Target');
  await linkPanel.handleLinkModal(successModal, successCtx);
  const successToken = [...successCtx.linkStore.keys()][0];
  const success = interaction('u6');
  await linkPanel.handleLinkConfirm(success, successCtx, successToken);
  assert.equal(db.prepare('SELECT discord_user_id FROM players WHERE id = ?').get(target.player.id).discord_user_id, 'u6');
  assert.equal(successCtx.linkStore.size, 0);
  assert.match(success.state.updates[0].content, /連携しました/);
});

test('confirmの同時クリックは最初のawait前のinFlight guardで二重処理を拒否する', async () => {
  const db = makeDb();
  create(db, 'Concurrent');
  const ctx = { db, linkStore: new Map() };
  const modal = interaction('u7', 'Concurrent');
  await linkPanel.handleLinkModal(modal, ctx);
  const token = [...ctx.linkStore.keys()][0];
  let release;
  const first = interaction('u7');
  first.update = () => new Promise((resolve) => { release = resolve; });
  const firstPromise = linkPanel.handleLinkConfirm(first, ctx, token);
  await Promise.resolve();
  const second = interaction('u7');
  await linkPanel.handleLinkConfirm(second, ctx, token);
  assert.match(second.state.replies[0].content, /処理中/);
  release();
  await firstPromise;
  assert.equal(ctx.linkStore.size, 0);
});

test('/statsは未連携だけephemeral、連携済みは最新stats/sample count付きで公開返信する', async () => {
  const db = makeDb();
  const unlinked = interaction('u8');
  await statsCommand.execute(unlinked, { db });
  assert.equal(unlinked.state.replies[0].ephemeral, true);

  const player = create(db, 'StatsUser', { rank: 'Legend', rating: 1600 });
  registerEntry(db, validateEntry({ name: 'StatsUser', rank: 'Master', rating: 1700 }), { action: 'update', playerId: player.player.id }, { source: 'ocr' });
  linkDiscordUser(db, player.player.id, 'u9');
  const linked = interaction('u9');
  await statsCommand.execute(linked, { db });
  assert.equal(linked.state.replies[0].ephemeral, undefined);
  const fields = linked.state.replies[0].embeds[0].data.fields.map((field) => field.value).join('\n');
  assert.match(fields, /Samples: 2/);
  assert.match(fields, /1700/);
});
