import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { runInNewContext } from 'node:vm';
import { openDatabase } from '../data/database.js';
import { validateEntry } from '../core/validation.js';
import { registerEntry } from '../core/player-service.js';
import { balanceRegisteredPlayers, predictRegisteredTeams } from '../app/routes/api.js';
import { buildTeams, partitionSignature } from '../core/team-builder.js';
import { renderTeamBuilderPage } from '../app/views/pages.js';

function dbWithPlayers(count) {
  const db = openDatabase(':memory:');
  for (let i = 0; i < count; i += 1) {
    registerEntry(db, validateEntry({ name: `WebPlayer${i}` }), { action: 'create' }, {});
  }
  return db;
}

test('GET /teamsのviewは登録者checkboxとTeams navを出力する', () => {
  const html = renderTeamBuilderPage([
    { id: 1, unite_name: 'A', discord_name: 'DiscordA', main_role: 'Attacker' },
    { id: 2, unite_name: 'B', main_role: null },
  ]);
  assert.match(html, /href="\/teams"/);
  assert.match(html, /type="checkbox" name="playerId" value="1"/);
  assert.match(html, /team-count/);
  assert.match(html, /team-reset/);
  assert.match(html, /rank-badge rank-unknown/);
  assert.match(html, /<h1>チーム分け<\/h1>/);
  assert.match(html, /チーム数/);
  assert.match(html, /1チームの人数/);
  assert.match(html, /希望ロール/);
  assert.match(html, /登録ロール: Attacker/);
  assert.match(html, /A[\s\S]*team-player-discord-name">DiscordA/);
  assert.doesNotMatch(html, /DB:|登録ロール: 未設定/);
  assert.match(html, /\/js\/team-page\.js/);
});

test('rank badgeは共通classと白文字でlight/dark両方のコントラストを確保する', async () => {
  const css = await readFile(new URL('../app/public/css/style.css', import.meta.url), 'utf8');
  const luminance = (hex) => {
    const channels = hex.match(/[0-9a-f]{2}/gi).map((part) => parseInt(part, 16) / 255)
      .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const badgeRule = css.match(/(?:^|\n)\.rank-badge \{([^}]*)\}/s)?.[1] ?? '';
  assert.match(badgeRule, /font-size: 12px;/);
  assert.match(badgeRule, /color: #fff;/);
  for (const rank of ['beginner', 'great', 'expert', 'veteran', 'ultra', 'master', 'legend']) {
    const match = css.match(new RegExp(`\\.rank-${rank}[^}]*background: (#[0-9a-f]{6})`, 'i'));
    assert.ok(match, `${rank} background exists`);
    const contrast = 1.05 / (luminance(match[1].slice(1)) + 0.05);
    assert.ok(contrast >= 4.5, `${rank} contrast ${contrast.toFixed(2)} must be >= 4.5`);
  }
});

test('Team Builder UIは未指定レーンをおまかせとして表示する', async () => {
  const element = () => ({
    listeners: new Map(),
    addEventListener(type, handler) { this.listeners.set(type, handler); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  });
  const form = element();
  const results = element();
  const status = element();
  const reset = element();
  const state = {
    form: {},
    candidates: [{
      teams: [
        {
          name: 'Team A',
          players: [
            { id: 1, name: 'OpenPlayer', discordName: 'DiscordOpen', strength: 25, assignedLane: 'top', preferences: { firstLane: null, secondLane: null } },
            { id: 2, name: 'FirstPlayer', strength: 25, assignedLane: 'top', preferences: { firstLane: 'top', secondLane: 'bottom' } },
          ],
        },
        {
          name: 'Team B',
          players: [
            { id: 3, name: 'SecondPlayer', strength: 25, assignedLane: 'bottom', preferences: { firstLane: 'top', secondLane: 'bottom' } },
            { id: 4, name: 'OtherPlayer', strength: 25, assignedLane: 'central', preferences: { firstLane: 'top', secondLane: 'bottom' } },
          ],
        },
      ],
      overall: {},
      quality: 0,
      balanceDifferencePercent: 0,
    }],
    pairingsByCandidate: [[[0, 1]]],
  };
  const pageScript = await readFile(new URL('../app/public/js/team-page.js', import.meta.url), 'utf8');
  runInNewContext(pageScript, {
    document: {
      getElementById(id) {
        return { 'team-form': form, 'team-results': results, 'team-status': status, 'team-reset': reset }[id] ?? null;
      },
    },
    fetch: async () => ({ ok: true, json: async () => state }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(results.innerHTML, /OpenPlayer[\s\S]*Top \/ おまかせ/);
  assert.match(results.innerHTML, /OpenPlayer[\s\S]*DiscordOpen/);
  assert.match(results.innerHTML, /FirstPlayer[\s\S]*Top \/ 第1希望/);
  assert.match(results.innerHTML, /SecondPlayer[\s\S]*Bottom \/ 第2希望/);
  assert.match(results.innerHTML, /OtherPlayer[\s\S]*Central \/ 希望外/);

  const source = { dataset: { dragCandidate: '0', dragTeam: '0', dragPlayer: '0' } };
  const destination = { dataset: { dragCandidate: '0', dragTeam: '1', dragPlayer: '1' } };
  results.listeners.get('dragstart')({
    target: { closest: () => source },
    dataTransfer: { effectAllowed: '', setData() {} },
  });
  await results.listeners.get('drop')({
    target: { closest: () => destination },
    preventDefault() {},
  });
  assert.match(results.innerHTML, /OtherPlayer[\s\S]*Top \/ 第1希望/);
  assert.match(results.innerHTML, /OpenPlayer[\s\S]*Central \/ おまかせ/);
});

test('Team Builder UIはbalance中のフォーム変更後に古い候補を適用・保存しない', async () => {
  const element = () => ({
    listeners: new Map(),
    addEventListener(type, handler) { this.listeners.set(type, handler); },
    querySelector(selector) {
      if (selector === '#team-count' || selector === '#team-size') return null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'input[name="playerId"]:checked') {
        return selectedIds.map((id) => ({ value: String(id) }));
      }
      return [];
    },
  });
  let selectedIds = [1, 2];
  const form = element();
  const results = element();
  const status = element();
  const reset = element();
  const requests = [];
  let resolveBalance;
  const balancePending = new Promise((resolve) => {
    resolveBalance = resolve;
  });
  const response = (payload) => ({ ok: true, json: async () => payload });
  const state = { version: 1, form: null, candidates: [], pairingsByCandidate: [] };
  const pageScript = await readFile(new URL('../app/public/js/team-page.js', import.meta.url), 'utf8');
  runInNewContext(pageScript, {
    document: {
      getElementById(id) {
        return { 'team-form': form, 'team-results': results, 'team-status': status, 'team-reset': reset }[id] ?? null;
      },
    },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      if (url === '/api/teams/state' && !options.method) return response(state);
      if (url === '/api/teams/state' && options.method === 'PUT') return response(state);
      if (url === '/api/teams/balance') return balancePending;
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const submit = form.listeners.get('submit')({ preventDefault() {} });
  selectedIds = [1, 3];
  form.listeners.get('change')({});
  await new Promise((resolve) => setImmediate(resolve));
  resolveBalance(response({
    candidates: [{
      teams: [
        { name: 'Old Team A', players: [{ id: 1, name: 'A', mu: 25, sigma: 8, displayRate: 1000 }] },
        { name: 'Old Team B', players: [{ id: 2, name: 'B', mu: 25, sigma: 8, displayRate: 1000 }] },
      ],
      overall: { worstPairDeviation: 0 },
      quality: 0,
      balanceDifferencePercent: 0,
    }],
  }));
  await submit;

  assert.doesNotMatch(results.innerHTML, /Old Team [AB]/);
  assert.equal(status.textContent, '条件を変更しました。再計算してください');
  const savedBodies = requests
    .filter(({ url, options }) => url === '/api/teams/state' && options.method === 'PUT')
    .map(({ options }) => JSON.parse(options.body));
  assert.ok(savedBodies.length > 0);
  assert.ok(savedBodies.every((body) => body.candidates.length === 0));
});

test('Team Builder UIは古いbalance失敗で2回目の計算中表示を上書きしない', async () => {
  const element = () => ({
    listeners: new Map(),
    addEventListener(type, handler) { this.listeners.set(type, handler); },
    querySelector(selector) {
      if (selector === '#team-count' || selector === '#team-size') return null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'input[name="playerId"]:checked') {
        return selectedIds.map((id) => ({ value: String(id) }));
      }
      return [];
    },
  });
  let selectedIds = [1, 2];
  const form = element();
  const results = element();
  const status = element();
  const reset = element();
  let rejectFirst;
  let resolveSecond;
  const firstBalance = new Promise((_, reject) => {
    rejectFirst = reject;
  });
  const secondBalance = new Promise((resolve) => {
    resolveSecond = resolve;
  });
  let balanceCalls = 0;
  const response = (payload, ok = true) => ({ ok, json: async () => payload });
  const state = { version: 1, form: null, candidates: [], pairingsByCandidate: [] };
  const pageScript = await readFile(new URL('../app/public/js/team-page.js', import.meta.url), 'utf8');
  runInNewContext(pageScript, {
    document: {
      getElementById(id) {
        return { 'team-form': form, 'team-results': results, 'team-status': status, 'team-reset': reset }[id] ?? null;
      },
    },
    fetch: async (url, options = {}) => {
      if (url === '/api/teams/state' && !options.method) return response(state);
      if (url === '/api/teams/state' && options.method === 'PUT') return response(state);
      if (url === '/api/teams/balance') {
        balanceCalls += 1;
        return balanceCalls === 1 ? firstBalance : secondBalance;
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const firstSubmit = form.listeners.get('submit')({ preventDefault() {} });
  form.listeners.get('change')({});
  selectedIds = [1, 3];
  const secondSubmit = form.listeners.get('submit')({ preventDefault() {} });
  assert.equal(status.textContent, '計算中...');

  rejectFirst(new Error('old request failed'));
  await firstSubmit;
  assert.equal(status.textContent, '計算中...');

  resolveSecond(response({ error: 'current request failed' }, false));
  await secondSubmit;
  assert.equal(status.textContent, '失敗');
});

test('team balance API pure handlerはprofileをcoreへ渡し、必要結果を返す', () => {
  const db = dbWithPlayers(4);
  const result = balanceRegisteredPlayers(db, { playerIds: [1, 2, 3, 4], teamCount: 2 });
  assert.equal(result.teams.length, 2);
  assert.equal(result.teams.reduce((sum, team) => sum + team.players.length, 0), 4);
  assert.equal(typeof result.overall.worstPairDeviation, 'number');
  assert.equal(result.meta.sizes.length, 2);
  assert.equal(result.candidates.length, 3);
  const signatures = result.candidates.map((candidate) =>
    candidate.teams
      .map((team) => team.players.map((player) => player.id).sort((a, b) => a - b).join(','))
      .sort()
      .join('|')
  );
  assert.equal(new Set(signatures).size, result.candidates.length);
  assert.ok(
    result.candidates.every(
      (candidate) =>
        candidate.overall.worstPairDeviation <= result.overall.worstPairDeviation + 0.02
    )
  );
});

test('team balance APIは公平性の許容範囲内で最大10候補を返す', () => {
  const db = dbWithPlayers(10);
  const result = balanceRegisteredPlayers(db, {
    playerIds: Array.from({ length: 10 }, (_, index) => index + 1),
    teamCount: 2,
  });
  assert.equal(result.candidates.length, 10);
});

test('team balance APIは10/15/20人の希望付き候補で重複せず、15人exact列挙を再利用する', () => {
  for (const count of [10, 15, 20]) {
    const db = dbWithPlayers(count);
    try {
      const preferences = Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          String(index + 1),
          {
            firstLane: ['top', 'central', 'bottom'][index % 3],
            secondLane: ['bottom', 'top', 'central'][index % 3],
          },
        ])
      );
      const startedAt = performance.now();
      const result = balanceRegisteredPlayers(db, {
        playerIds: Array.from({ length: count }, (_, index) => index + 1),
        teamCount: count / 5,
        preferences,
      });
      const elapsedMs = performance.now() - startedAt;
      assert.equal(result.candidates.length, 10);
      const signatures = result.candidates.map((candidate) =>
        candidate.teams
          .map((team) => team.players.map((player) => player.id).sort((a, b) => a - b).join(','))
          .sort()
          .join('|')
      );
      assert.equal(new Set(signatures).size, 10, `${count}人候補に重複があります`);
      assert.ok(Number.isFinite(elapsedMs), `${count}人候補生成時間を計測できません`);
      if (count === 15) assert.equal(result.meta.method, 'exact');
    } finally {
      db.close();
    }
  }
});

test('exact candidate cacheは10候補を一度の列挙から返し、逐次exclude結果と一致する', () => {
  const players = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    name: `CachedPlayer${index + 1}`,
    mu: 25 + (index % 3),
    sigma: 4,
    preferences: {
      firstLane: ['top', 'central', 'bottom'][index % 3],
      secondLane: ['bottom', 'top', 'central'][index % 3],
    },
  }));
  const signature = (result) => partitionSignature(result.teams.map((team) => team.players));
  const cached = [];
  const exactCache = {};
  for (let index = 0; index < 10; index += 1) {
    const result = buildTeams(players, {
      teamCount: 2,
      seed: index,
      exactCandidateCache: exactCache,
      ...(cached.length
        ? {
            excludePartitions: cached.map(signature),
            rerollBaselineWPD: cached.reduce(
              (minimum, item) => Math.min(minimum, item.overall.worstPairDeviation),
              Infinity
            ),
          }
        : {}),
    });
    assert.equal(result.teams.length, 2);
    cached.push(result);
  }
  assert.equal(exactCache.enumerations, 1);

  const uncached = [];
  for (let index = 0; index < 10; index += 1) {
    const result = buildTeams(players, {
      teamCount: 2,
      seed: index,
      ...(uncached.length
        ? {
            excludePartitions: uncached.map(signature),
            rerollBaselineWPD: uncached.reduce(
              (minimum, item) => Math.min(minimum, item.overall.worstPairDeviation),
              Infinity
            ),
          }
        : {}),
    });
    assert.equal(result.teams.length, 2);
    uncached.push(result);
  }
  assert.deepEqual(cached.map(signature), uncached.map(signature));
  assert.deepEqual(
    cached.map((result) => result.meta.scoreParts),
    uncached.map((result) => result.meta.scoreParts)
  );
});

test('team balance APIは重複/unknown/2人未満/invalid optionsを400相当のErrorにする', () => {
  const db = dbWithPlayers(2);
  for (const body of [
    { playerIds: [1, 1] },
    { playerIds: [1, 99] },
    { playerIds: [1] },
    { playerIds: [1, 2], teamSize: 0 },
    { playerIds: [1, 2], teamCount: 'nope' },
    { playerIds: ['1', 2] },
  ]) {
    assert.throws(() => balanceRegisteredPlayers(db, body));
  }
});

test('team prediction APIは現在のDB ratingから選択カードの勝率だけを再計算する', () => {
  const db = dbWithPlayers(4);
  const result = predictRegisteredTeams(db, {
    teams: [[1, 2], [3, 4]],
    pairings: [[0, 1]],
  });
  assert.equal(result.predictions.length, 1);
  assert.equal(result.predictions[0].a, 0);
  assert.equal(result.predictions[0].b, 1);
  assert.equal(result.predictions[0].winRateA + result.predictions[0].winRateB, 100);
  assert.throws(() => predictRegisteredTeams(db, {
    teams: [[1, 2], [2, 3]],
    pairings: [[0, 1]],
  }));
  assert.throws(() => predictRegisteredTeams(db, {
    teams: [[1], [2], [3], [4]],
    pairings: [[0, 1], [0, 2]],
  }));
  db.close();
});
