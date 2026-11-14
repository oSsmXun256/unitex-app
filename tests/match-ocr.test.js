import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyActiveTab,
  detectUniteApiModal,
  inferWinner,
  uniteApiRegions,
  UNITE_API_REFERENCE_SIZE,
  UNITE_API_SCREEN_TYPE,
  matchRegions,
  mergeMatchObservations,
} from '../app/public/js/match-ocr/layout.js';
import { computeMatchFingerprint, fingerprintParts } from '../app/public/js/match-ocr/fingerprint.js';
import { observationFromUniteApiValues } from '../app/public/js/match-ocr/reader.js';
import {
  renderMatchDetailPage,
  renderMatchImportPage,
  renderMatchesListPage,
  renderPlayerDetailPage,
  formatRankV2,
} from '../app/views/pages.js';

function screen(type, rows, scores = { left: '241', right: '40' }) {
  return {
    screenType: type,
    teamScores: scores,
    resultLabels: { left: 'WIN', right: 'LOSE' },
    players: rows,
    rawObservation: { screenType: type, fixture: true },
  };
}

function rows() {
  return ['left', 'right'].flatMap((side) => Array.from({ length: 5 }, (_, index) => ({
    side,
    slot: index + 1,
    name: `${side}-${index + 1}`,
    level: String(13 + index),
  })));
}

function solidImageContext(width, height, color = [40, 45, 60]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = color[0];
    data[index + 1] = color[1];
    data[index + 2] = color[2];
    data[index + 3] = 255;
  }
  return {
    getImageData(x, y, requestedWidth, requestedHeight) {
      assert.equal(x, 0);
      assert.equal(y, 0);
      assert.equal(requestedWidth, width);
      assert.equal(requestedHeight, height);
      return { data, width, height };
    },
  };
}

function panelImageContext(width, height, box) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = 8;
    data[index + 1] = 12;
    data[index + 2] = 20;
    data[index + 3] = 255;
  }
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let x = box.x; x < box.x + box.width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 40;
      data[index + 1] = 45;
      data[index + 2] = 60;
    }
  }
  return {
    getImageData(x, y, requestedWidth, requestedHeight) {
      assert.equal(x, 0);
      assert.equal(y, 0);
      assert.equal(requestedWidth, width);
      assert.equal(requestedHeight, height);
      return { data, width, height };
    },
  };
}

test('match fixed layout has ten side+slot rows for both screen types', () => {
  for (const type of ['detail', 'battle-data']) {
    const regions = matchRegions(type);
    for (const side of ['left', 'right']) {
      for (let slot = 1; slot <= 5; slot += 1) {
        assert.ok(regions[`${side}-${slot}:name`]);
        assert.ok(regions[`${side}-${slot}:level`]);
      }
    }
    assert.equal(Object.keys(regions).filter((key) => key.includes(':name')).length, 10);
  }
  assert.deepEqual(Object.keys(matchRegions('unknown')), []);
});

test('active tab classifier blocks unknown/tied screenshots', () => {
  assert.equal(classifyActiveTab({ detail: 0.91, battleData: 0.04 }), 'detail');
  assert.equal(classifyActiveTab({ detail: 0.03, 'battle-data': 0.88 }), 'battle-data');
  assert.equal(classifyActiveTab({ detail: 0.41, battleData: 0.39 }), null);
  assert.equal(classifyActiveTab({ detail: 0.02, battleData: 0.04 }), null);
  assert.equal(inferWinner({ leftLabel: 'WIN', rightLabel: 'LOSE', leftScore: '1', rightScore: '999' }), 'left');
});

test('UniteAPI layout is normalized to the detected modal and keeps side+slot rows', () => {
  const modal = { x: 451, y: 135, width: 1004, height: 642 };
  const regions = uniteApiRegions(modal, 1905, 1976);
  assert.equal(Object.keys(regions).length, 84);
  assert.deepEqual(UNITE_API_REFERENCE_SIZE, { width: 998, height: 634 });
  assert.equal(regions['left-1:damageDealt'].uniteApi, true);
  assert.equal(regions['right-5:score'].uniteApi, true);
  assert.ok(regions['left-1:name'].box.x > modal.x / 1905);
  assert.ok(regions['right-1:name'].box.y > regions['left-5:name'].box.y);
  assert.equal(inferWinner({
    leftLabel: 'LOSS SURRENDERED',
    rightLabel: 'VICTORY',
    leftScore: '56',
    rightScore: '654',
  }), 'right');
});

test('UniteAPI modal detection accepts full-page and modal-crop images only', () => {
  const modal = { x: 451, y: 135, width: 1004, height: 642 };
  const full = detectUniteApiModal(
    panelImageContext(1905, 1976, modal),
    1905,
    1976
  );
  assert.equal(full?.screenType, UNITE_API_SCREEN_TYPE);
  assert.equal(full?.cropped, false);
  assert.ok(full?.box.x >= 449 && full.box.x <= modal.x);
  assert.ok(full?.box.y >= 133 && full.box.y <= modal.y);
  assert.ok(full?.box.width >= modal.width && full.box.width <= modal.width + 8);
  assert.ok(full?.box.height >= modal.height && full.box.height <= modal.height + 8);

  const crop = detectUniteApiModal(solidImageContext(998, 634), 998, 634);
  assert.deepEqual(crop?.box, { x: 0, y: 0, width: 998, height: 634 });
  assert.equal(crop?.cropped, true);
  assert.equal(
    detectUniteApiModal(solidImageContext(998, 634, [8, 12, 20]), 998, 634),
    null
  );
});

test('UniteAPI observation keeps production row shape and raw modal metadata', () => {
  const values = {
    'header:left-score': { text: '56', confidence: 0.9 },
    'header:right-score': { text: '654', confidence: 0.9 },
    'header:left-result': { text: 'LOSS SURRENDERED', confidence: 0.8 },
    'header:right-result': { text: 'VICTORY', confidence: 0.8 },
  };
  for (const side of ['left', 'right']) {
    for (let slot = 1; slot <= 5; slot += 1) {
      const key = `${side}-${slot}`;
      for (const [field, text] of Object.entries({
        name: `${side}-${slot}`,
        level: '14',
        score: '93',
        kos: side === 'right' ? '11' : '0',
        assists: '9',
        damageDealt: '56.2k',
        damageTaken: '31.0k',
        healing: '7.5k',
      })) {
        values[`${key}:${field}`] = { text, confidence: 0.7 };
      }
    }
  }
  const modalBox = { x: 451, y: 135, width: 1004, height: 642 };
  const observation = observationFromUniteApiValues(
    values,
    { width: 1905, height: 1976 },
    modalBox
  );
  assert.equal(observation.screenType, UNITE_API_SCREEN_TYPE);
  assert.equal(observation.winner, 'right');
  assert.deepEqual(observation.teamScores, { left: '56', right: '654' });
  assert.deepEqual(observation.players.map((row) => `${row.side}:${row.slot}`), [
    'left:1', 'left:2', 'left:3', 'left:4', 'left:5',
    'right:1', 'right:2', 'right:3', 'right:4', 'right:5',
  ]);
  assert.deepEqual(observation.players[0], {
    side: 'left',
    slot: 1,
    name: 'left-1',
    level: '14',
    score: '93',
    kos: '0',
    assists: '9',
    performance: null,
    damageDealt: '56.2k',
    damageDealtPct: null,
    damageTaken: '31.0k',
    damageTakenPct: null,
    healing: '7.5k',
    healingPct: null,
    confidence: {
      name: 0.7,
      level: 0.7,
      score: 0.7,
      kos: 0.7,
      assists: 0.7,
      damageDealt: 0.7,
      damageTaken: 0.7,
      healing: 0.7,
    },
  });
  assert.deepEqual(observation.rawObservation.modalBox, modalBox);
  assert.equal(observation.rawObservation.fields['right-5:healing'].text, '7.5k');
});

test('merge uses side+slot and keeps OCR numeric text raw', () => {
  const detailRows = rows().map((row, index) => ({
    ...row,
    score: index === 0 ? '241' : '0',
    kos: String(index),
    assists: String(index + 1),
    performance: String(91 - index),
  }));
  const battleRows = rows().map((row, index) => ({
    ...row,
    damageDealt: index === 0 ? '73,621' : '41280',
    damageDealtPct: index === 0 ? '32.1%' : '18%',
    damageTaken: '68620',
    damageTakenPct: '24.2%',
    healing: '36738',
    healingPct: '41.9%',
  })).reverse();
  const merged = mergeMatchObservations({
    detail: screen('detail', detailRows),
    'battle-data': screen('battle-data', battleRows),
  });
  assert.equal(merged.winner, 'left');
  assert.deepEqual(merged.teamScores, { left: '241', right: '40' });
  assert.deepEqual(merged.players.map((row) => `${row.side}:${row.slot}`), [
    'left:1', 'left:2', 'left:3', 'left:4', 'left:5',
    'right:1', 'right:2', 'right:3', 'right:4', 'right:5',
  ]);
  assert.equal(merged.players[0].damageDealt, '73,621');
  assert.equal(merged.players[0].damageDealtPct, '32.1%');
  assert.equal(typeof merged.players[0].damageDealt, 'string');
});

test('merge output remains in deterministic side+slot order and does not coerce values', () => {
  const detailRows = rows().map((row, index) => ({ ...row, score: index === 0 ? '241' : '0' }));
  const battleRows = rows().map((row) => ({ ...row, damageDealtPct: '32.1%' }));
  const merged = mergeMatchObservations({ detail: screen('detail', detailRows), 'battle-data': screen('battle-data', battleRows) });
  assert.deepEqual(merged.players.map((row) => `${row.side}:${row.slot}`).slice(0, 5), ['left:1', 'left:2', 'left:3', 'left:4', 'left:5']);
  assert.equal(merged.players[0].score, '241');
  assert.equal(merged.players[0].damageDealtPct, '32.1%');
  assert.equal(typeof merged.players[0].score, 'string');
});

test('fingerprint input is always Detail then Battle Data', async () => {
  const file = (value) => ({ arrayBuffer: async () => new TextEncoder().encode(value).buffer });
  const screens = { 'battle-data': { file: file('battle') }, detail: { file: file('detail') } };
  assert.deepEqual(fingerprintParts(screens).map((part) => part.type), ['detail', 'battle-data']);
  const ordered = await computeMatchFingerprint(screens);
  const swapped = await computeMatchFingerprint({ detail: { file: file('battle') }, 'battle-data': { file: file('detail') } });
  assert.match(ordered, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(ordered, swapped);
});

test('fingerprint supports one UniteAPI image and rejects incomplete mixed inputs', async () => {
  const file = (value) => ({ arrayBuffer: async () => new TextEncoder().encode(value).buffer });
  const screens = { [UNITE_API_SCREEN_TYPE]: { file: file('unite-api') } };
  assert.deepEqual(fingerprintParts(screens).map((part) => part.type), [UNITE_API_SCREEN_TYPE]);
  assert.match(await computeMatchFingerprint(screens), /^sha256:[0-9a-f]{64}$/);
  await assert.rejects(
    computeMatchFingerprint({ detail: { file: file('detail') }, [UNITE_API_SCREEN_TYPE]: screens[UNITE_API_SCREEN_TYPE] }),
    /UniteAPIと公式結果画面は同時にfingerprintへ指定できません/
  );
});

test('match pages expose the two-screen editor and saved match views', () => {
  const importHtml = renderMatchImportPage();
  assert.match(importHtml, /id="match-file-input"/);
  assert.match(importHtml, /id="match-new-match"/);
  assert.match(importHtml, /id="match-save-only"/);
  assert.match(importHtml, /id="match-save-rating"/);
  assert.match(importHtml, /Pokémonは画像のアイコンから自動認識しません/);
  assert.match(importHtml, /match-ocr\/match-ocr-page\.js/);
  const listHtml = renderMatchesListPage([{ id: 1, winner_side: 'left', left_score: 241, right_score: 40, rating_updated: 0, source_fingerprint: 'sha256:x' }]);
  assert.match(listHtml, /href="\/matches\/1"/);
  assert.match(listHtml, /<div class="preview-scroll"><table class="table">/);
  const detailHtml = renderMatchDetailPage({
    id: 1,
    winner_side: 'left',
    left_score: 241,
    right_score: 40,
    observed_at: 'now',
    source: 'ocr',
    source_fingerprint: 'x',
    rating_updated: 0,
    players: [{ side: 'left', slot: 1, player_name: '<A&>', pokemon: 'Blaziken' }],
    ratingChanges: [],
  });
  assert.match(detailHtml, /class="match-team winner"/);
  assert.match(detailHtml, /class="match-player-card"/);
  assert.doesNotMatch(detailHtml, /match-detail-table/);
  assert.match(detailHtml, /Blaziken/);
  assert.match(detailHtml, /&lt;A&amp;&gt;/);
  assert.doesNotMatch(detailHtml, /<A&>/);
  assert.match(detailHtml, /Rating更新/);
});

test('rank表示は旧ratingを現在MPだけにfallbackする', () => {
  assert.equal(formatRankV2({ rank: 'Master', rankPoints: null, rating: 850 }), 'Master 850 MP');
  assert.equal(formatRankV2({ rank: 'Master', rankPoints: 0, rating: 850 }), 'Master 0 MP');
  assert.equal(formatRankV2({ rank: 'Master' }), 'Master');
});

test('player詳細は旧ratingを最新値と取得履歴の現在MPに表示する', () => {
  const html = renderPlayerDetailPage({
    identity: { id: 1, uniteName: 'LegacyMaster', discordUserId: null, mainRole: null },
    externalStats: {
      rank: 'Master', rankPoints: null, rating: 850,
      peakRank: 'Master', peakRankClass: null, peakRankPoints: null,
      seasonPokemon: [], matchHistory: [], observedAt: '2026-01-01T00:00:00.000Z',
    },
    unitexRating: { displayRate: 1000, confidence: 'Low', games: 0, mu: 25, sigma: 8.333 },
  }, [{
    observed_at: '2026-01-01T00:00:00.000Z',
    rank: 'Master', rank_points: null, rating: 850,
    peak_rank: 'Master', peak_rank_class: null, peak_rank_points: null,
    win_rate: null, battles: null, source: 'manual',
  }]);
  assert.ok((html.match(/Master 850 MP/g) ?? []).length >= 2);
});
