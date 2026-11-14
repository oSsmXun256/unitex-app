/** Standalone browser OCR smoke test for the two supplied match fixtures. */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { openDatabase } from '../data/database.js';
import { registerEntry } from '../core/player-service.js';
import { validateEntry } from '../core/validation.js';
import { createApp } from '../app/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'tests', 'ocr-fixtures');
const DETAIL = path.join(FIXTURE_DIR, 'match-detail.png');
const BATTLE = path.join(FIXTURE_DIR, 'match-battle-data.png');
const EXPECTED_DETAIL = path.join(FIXTURE_DIR, 'match-detail.expected.json');
const EXPECTED_BATTLE = path.join(FIXTURE_DIR, 'match-battle-data.expected.json');

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').replace(/[‐‑‒–—−]/g, '-').replace(/\s+/g, '').toLowerCase();
}

function numberText(value) {
  return String(value ?? '').replace(/[,\s%]/g, '');
}

function assertEqual(actual, expected, label, failures) {
  if (actual !== expected) failures.push(`${label}: expected=${expected} actual=${actual}`);
}

async function main() {
  const required = [DETAIL, BATTLE, EXPECTED_DETAIL, EXPECTED_BATTLE,
    path.join(ROOT, 'app', 'public', 'ocr', 'models', 'det.onnx'),
    path.join(ROOT, 'app', 'public', 'ocr', 'models', 'rec.onnx'),
    path.join(ROOT, 'app', 'public', 'ocr', 'ort', 'ort.webgpu.min.js')];
  const missing = required.filter((file) => !existsSync(file));
  if (missing.length) {
    console.log('[SKIP] match browser OCR requires:');
    for (const file of missing) console.log(`  - ${path.relative(ROOT, file)}`);
    return 0;
  }
  const expectedDetail = JSON.parse(await readFile(EXPECTED_DETAIL, 'utf8'));
  const expectedBattle = JSON.parse(await readFile(EXPECTED_BATTLE, 'utf8'));
  const detailBytes = await readFile(DETAIL);
  const db = openDatabase(':memory:');
  for (const row of [...expectedDetail.players, ...expectedBattle.players]) {
    if (db.prepare('SELECT 1 FROM players WHERE unite_name_normalized = ?').get(normalizeText(row.name))) continue;
    registerEntry(db, validateEntry({ name: row.name }), { action: 'create' }, {});
  }
  const { app } = createApp({ db });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const browser = await chromium.launch({ headless: true, args: process.env.UNITEX_OCR_FORCE_CPU ? ['--disable-webgpu'] : ['--enable-unsafe-webgpu'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on('console', (message) => {
    if (message.type() === 'error') console.log(`[browser:error] ${message.text()}`);
  });
  try {
    await page.goto(`http://127.0.0.1:${port}/matches/import`, { waitUntil: 'domcontentloaded' });
    await page.setInputFiles('#match-file-input', [BATTLE, DETAIL]);
    await page.waitForFunction(() => window.__unitexMatchOcr?.getState().observation != null, null, { timeout: 180_000 });
    const state = await page.evaluate(() => window.__unitexMatchOcr.getState());
    const failures = [];
    assertEqual(Object.keys(state.screens).sort().join(','), 'battle-data,detail', 'screen types', failures);
    assertEqual(state.observation.winner, 'left', 'winner', failures);
    assertEqual(numberText(state.observation.teamScores.left), '241', 'left score', failures);
    assertEqual(numberText(state.observation.teamScores.right), '40', 'right score', failures);
    const expectedRows = [...expectedDetail.players].sort((a, b) => `${a.side}:${a.slot}`.localeCompare(`${b.side}:${b.slot}`));
    const actualRows = [...state.observation.players].sort((a, b) => `${a.side}:${a.slot}`.localeCompare(`${b.side}:${b.slot}`));
    for (const expected of expectedRows) {
      const actual = actualRows.find((row) => row.side === expected.side && row.slot === expected.slot);
      if (!actual) {
        failures.push(`missing row ${expected.side}:${expected.slot}`);
        continue;
      }
      assertEqual(normalizeText(actual.name), normalizeText(expected.name), `${expected.side}:${expected.slot} name`, failures);
      assertEqual(numberText(actual.level), numberText(expected.level), `${expected.side}:${expected.slot} level`, failures);
      for (const field of ['score', 'kos', 'assists', 'performance']) {
        assertEqual(numberText(actual[field]), numberText(expected[field]), `${expected.side}:${expected.slot} ${field}`, failures);
      }
      const battleExpected = expectedBattle.players.find((row) => row.side === expected.side && row.slot === expected.slot);
      const battleActual = actual;
      for (const field of ['damageDealt', 'damageDealtPct', 'damageTaken', 'damageTakenPct', 'healing', 'healingPct']) {
        assertEqual(numberText(battleActual[field]), numberText(battleExpected[field]), `${expected.side}:${expected.slot} ${field}`, failures);
      }
    }
    console.log(`screens=${JSON.stringify(Object.keys(state.screens))} rows=${actualRows.length} fingerprint=${state.observation.sourceFingerprint}`);
    if (failures.length) {
      console.log(`FAIL (${failures.length})`);
      failures.forEach((failure) => console.log(`  ${failure}`));
      for (const type of ['detail', 'battle-data']) {
        const fields = state.screens[type]?.rawObservation?.fields ?? {};
        console.log(`${type} candidate diagnostics:`, JSON.stringify(
          Object.fromEntries(Object.entries(fields).filter(([key]) => key.includes(':name') || key.includes(':level'))),
          null,
          2
        ));
      }
      return 1;
    }
    await page.locator('tr[data-position="left:1"] input[data-field="pokemon"]').fill('Blaziken');
    await page.check('#match-confirmed');
    await page.click('#match-server-preview');
    await page.waitForFunction(() => document.querySelector('#match-action-status')?.textContent.includes('OK'), null, { timeout: 15_000 });
    const preview = await page.evaluate(() => window.__unitexMatchOcr.getState().preview);
    if (!preview?.ok) {
      console.log(`FAIL server preview: ${JSON.stringify(preview?.errors ?? [])}`);
      return 1;
    }
    await page.waitForFunction(() => !document.querySelector('#match-save-rating')?.disabled, null, { timeout: 15_000 });
    await page.click('#match-save-rating');
    await page.waitForSelector('#match-action-status a[href^="/matches/"]', { timeout: 15_000 });
    const matchId = await page.evaluate(() => {
      const href = document.querySelector('#match-action-status a[href^="/matches/"]')?.getAttribute('href') ?? '';
      return Number(href.split('/').pop());
    });
    const savedMatch = db.prepare('SELECT rating_updated FROM matches WHERE id = ?').get(matchId);
    assertEqual(Number(savedMatch?.rating_updated), 1, 'matches.rating_updated', failures);
    const ratingCount = db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id = ?').get(matchId).count;
    assertEqual(Number(ratingCount), 10, 'match rating history rows', failures);
    const gamesCount = db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id = ? AND games = 1').get(matchId).count;
    assertEqual(Number(gamesCount), 10, 'match rating games=1 rows', failures);
    const pokemon = db.prepare('SELECT pokemon FROM match_players WHERE match_id = ? AND side = ? AND slot = ?').get(matchId, 'left', 1);
    assertEqual(pokemon?.pokemon, 'Blaziken', 'manual pokemon persistence', failures);
    await page.click('#match-new-match');
    const resetState = await page.evaluate(() => window.__unitexMatchOcr.getState());
    assertEqual(Object.keys(resetState.screens).length, 0, 'reset screen state', failures);
    assertEqual(resetState.observation, null, 'reset observation', failures);
    assertEqual(resetState.preview, null, 'reset server preview', failures);
    assertEqual(resetState.dirty, true, 'reset dirty state', failures);
    const resetUi = await page.evaluate(() => ({
      editorHidden: document.querySelector('#match-editor')?.classList.contains('hidden'),
      confirmed: document.querySelector('#match-confirmed')?.checked,
      winner: document.querySelector('#match-winner')?.value,
      leftScore: document.querySelector('#match-left-score')?.value,
      rightScore: document.querySelector('#match-right-score')?.value,
      table: document.querySelector('#match-player-table')?.textContent,
    }));
    assertEqual(resetUi.editorHidden, true, 'reset editor visibility', failures);
    assertEqual(resetUi.confirmed, false, 'reset human confirmation', failures);
    assertEqual(resetUi.winner, '', 'reset winner input', failures);
    assertEqual(resetUi.leftScore, '', 'reset left score input', failures);
    assertEqual(resetUi.rightScore, '', 'reset right score input', failures);
    assertEqual(resetUi.table, '', 'reset player table', failures);
    await page.setInputFiles('#match-file-input', [
      { name: 'detail-a.png', mimeType: 'image/png', buffer: detailBytes },
      { name: 'detail-b.png', mimeType: 'image/png', buffer: detailBytes },
    ]);
    await page.waitForSelector('#match-screen-detail.error', { timeout: 180_000 });
    const duplicateUi = await page.evaluate(() => ({
      editorHidden: document.querySelector('#match-editor')?.classList.contains('hidden'),
      resetVisible: !document.querySelector('#match-new-match')?.hidden,
    }));
    assertEqual(duplicateUi.editorHidden, true, 'duplicate screen hides editor', failures);
    assertEqual(duplicateUi.resetVisible, true, 'duplicate screen keeps reset visible', failures);
    await page.click('#match-new-match');
    const duplicateResetState = await page.evaluate(() => window.__unitexMatchOcr.getState());
    assertEqual(Object.keys(duplicateResetState.screens).length, 0, 'duplicate reset screens', failures);
    assertEqual(duplicateResetState.observation, null, 'duplicate reset observation', failures);
    await page.goto(`http://127.0.0.1:${port}/matches/${matchId}`, { waitUntil: 'domcontentloaded' });
    const detailText = await page.locator('.match-detail-table').textContent();
    if (!detailText?.includes('Blaziken')) failures.push('manual pokemon match detail display: missing Blaziken');
    if (failures.length) {
      console.log(`FAIL persisted rating assertions (${failures.length})`);
      failures.forEach((failure) => console.log(`  ${failure}`));
      return 1;
    }
    console.log('PASS match OCR browser fixture + server preview/save+rating flow');
    return 0;
  } finally {
    await browser.close();
    server.close();
    db.close();
  }
}

process.exitCode = await main();
