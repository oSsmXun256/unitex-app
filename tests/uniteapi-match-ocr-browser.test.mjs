/** Browser OCR check for the local UniteAPI Match Details fixture. */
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
const FIXTURE = path.join(ROOT, 'tests', 'ocr-fixtures', 'uniteapi-match.png');
const EXPECTED = path.join(ROOT, 'tests', 'ocr-fixtures', 'uniteapi-match.expected.json');
const OFFICIAL_FIXTURES = [
  path.join(ROOT, 'tests', 'ocr-fixtures', 'match-detail.png'),
  path.join(ROOT, 'tests', 'ocr-fixtures', 'match-battle-data.png'),
];
const MODELS = [
  path.join(ROOT, 'app', 'public', 'ocr', 'models', 'det.onnx'),
  path.join(ROOT, 'app', 'public', 'ocr', 'models', 'rec.onnx'),
  path.join(ROOT, 'app', 'public', 'ocr', 'ort', 'ort.webgpu.min.js'),
];

function compact(value) {
  return String(value ?? '').replace(/[,%\s]/g, '').toLowerCase();
}

function assertEqual(actual, expected, label, failures) {
  if (actual !== expected) failures.push(`${label}: expected=${expected} actual=${actual}`);
}

async function detectImage(page, base64, crop = null) {
  return page.evaluate(async ({ base64: source, crop: cropBox }) => {
    const { detectUniteApiModal } = await import('/js/match-ocr/layout.js');
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = cropBox?.width ?? image.naturalWidth;
    canvas.height = cropBox?.height ?? image.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (cropBox) {
      ctx.drawImage(
        image,
        cropBox.x,
        cropBox.y,
        cropBox.width,
        cropBox.height,
        0,
        0,
        cropBox.width,
        cropBox.height
      );
    } else {
      ctx.drawImage(image, 0, 0);
    }
    return detectUniteApiModal(ctx, canvas.width, canvas.height);
  }, { base64, crop });
}

function normalizeName(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

async function main() {
  const missing = [FIXTURE, EXPECTED, ...MODELS].filter((file) => !existsSync(file));
  if (missing.length) {
    console.log('[SKIP] UniteAPI browser OCR requires:');
    for (const file of missing) console.log(`  - ${path.relative(ROOT, file)}`);
    return 0;
  }
  const expected = JSON.parse(await readFile(EXPECTED, 'utf8'));
  const db = openDatabase(':memory:');
  for (const row of expected.players) {
    registerEntry(db, validateEntry({ name: row.name }), { action: 'create' }, {});
  }
  const { app } = createApp({ db });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const browser = await chromium.launch({
    headless: true,
    args: process.env.UNITEX_OCR_FORCE_CPU ? ['--disable-webgpu'] : ['--enable-unsafe-webgpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  try {
    await page.goto(`http://127.0.0.1:${port}/matches/import`, { waitUntil: 'domcontentloaded' });
    const fixtureBase64 = (await readFile(FIXTURE)).toString('base64');
    const fullDetection = await detectImage(page, fixtureBase64);
    const cropDetection = fullDetection?.box
      ? await detectImage(page, fixtureBase64, fullDetection.box)
      : null;
    const officialDetections = await Promise.all(
      OFFICIAL_FIXTURES.filter((file) => existsSync(file)).map(async (file) =>
        detectImage(page, (await readFile(file)).toString('base64'))
      )
    );
    await page.setInputFiles('#match-file-input', FIXTURE);
    await page.waitForFunction(
      () => window.__unitexMatchOcr?.getState().observation?.screenType === 'unite-api',
      null,
      { timeout: 180_000 }
    );
    const state = await page.evaluate(() => window.__unitexMatchOcr.getState());
    const failures = [];
    assertEqual(Object.keys(state.screens).join(','), 'unite-api', 'screen type', failures);
    assertEqual(state.observation.screenType, expected.screenType, 'observation screen type', failures);
    assertEqual(compact(state.observation.winner), expected.winner, 'winner', failures);
    assertEqual(compact(state.observation.teamScores.left), expected.teamScores.left, 'purple score', failures);
    assertEqual(compact(state.observation.teamScores.right), expected.teamScores.right, 'orange score', failures);
    const actualRows = state.observation.players ?? [];
    assertEqual(actualRows.length, 10, 'row count', failures);
    assertEqual(new Set(actualRows.map((row) => `${row.side}:${row.slot}`)).size, 10, 'unique side+slot rows', failures);
    const expectedByPosition = new Map(expected.players.map((row) => [`${row.side}:${row.slot}`, row]));
    const actualByPosition = new Map(actualRows.map((row) => [`${row.side}:${row.slot}`, row]));
    for (const [position, expectedRow] of expectedByPosition) {
      const actual = actualByPosition.get(position);
      if (!actual) {
        failures.push(`missing row ${position}`);
        continue;
      }
      for (const field of ['level', 'score', 'kos', 'assists', 'damageDealt', 'damageTaken', 'healing']) {
        assertEqual(compact(actual[field]), compact(expectedRow[field]), `${position} ${field}`, failures);
      }
    }
    const modal = state.screens['unite-api'].rawObservation?.modalBox;
    if (!modal || modal.width < 900 || modal.height < 600 || modal.x < 400 || modal.y < 100) {
      failures.push(`modal box was not detected: ${JSON.stringify(modal)}`);
    }
    assertEqual(JSON.stringify(fullDetection?.box ?? null), JSON.stringify(modal ?? null), 'full-page modal detection', failures);
    assertEqual(Boolean(fullDetection?.cropped), false, 'full-page crop flag', failures);
    assertEqual(Boolean(cropDetection?.cropped), true, 'modal-crop detection', failures);
    assertEqual(JSON.stringify(cropDetection?.box ?? null), JSON.stringify({ x: 0, y: 0, width: modal?.width, height: modal?.height }), 'modal-crop box', failures);
    for (const [index, detection] of officialDetections.entries()) {
      assertEqual(detection, null, `official fixture ${index + 1} is not UniteAPI`, failures);
    }
    const nameBox = state.screens['unite-api'].rawObservation?.fields?.['left-1:name']?.box;
    if (!nameBox || nameBox.x + nameBox.width >= modal.x + modal.width * 0.34) {
      failures.push(`name ROI reaches Skills column: ${JSON.stringify(nameBox)}`);
    }
    console.log(`official-uniteapi-detections=${JSON.stringify(officialDetections)} name-roi=${JSON.stringify(nameBox)}`);
    const rawDamage = state.observation.players.find((row) => row.side === 'left' && row.slot === 1)?.damageDealt;
    if (!/[kKmM]$/.test(String(rawDamage ?? ''))) failures.push(`raw compact unit was not preserved: ${rawDamage}`);
    const expectedByPositionForReport = new Map(expected.players.map((row) => [`${row.side}:${row.slot}`, row]));
    console.log(`screen=unite-api rows=${actualRows.length} modal=${JSON.stringify(modal)} full=${JSON.stringify(fullDetection?.box ?? null)} crop=${JSON.stringify(cropDetection?.box ?? null)}`);
    console.log('expected-vs-actual=', JSON.stringify(actualRows.map((row) => {
      const expectedRow = expectedByPositionForReport.get(`${row.side}:${row.slot}`);
      return {
        position: `${row.side}:${row.slot}`,
        expected: expectedRow && { level: expectedRow.level, score: expectedRow.score, kos: expectedRow.kos, assists: expectedRow.assists, damageDealt: expectedRow.damageDealt, damageTaken: expectedRow.damageTaken, healing: expectedRow.healing },
        actual: { level: row.level, score: row.score, kos: row.kos, assists: row.assists, damageDealt: row.damageDealt, damageTaken: row.damageTaken, healing: row.healing },
      };
    })));
    const nameMismatches = actualRows.flatMap((row) => {
      const expectedRow = expectedByPositionForReport.get(`${row.side}:${row.slot}`);
      return expectedRow && normalizeName(row.name) !== normalizeName(expectedRow.name)
        ? [`${row.side}:${row.slot} expected=${expectedRow.name} actual=${row.name}`]
        : [];
    });
    console.log(`name-observations=${JSON.stringify(actualRows.map((row) => ({ position: `${row.side}:${row.slot}`, expected: expectedByPositionForReport.get(`${row.side}:${row.slot}`)?.name, actual: row.name })))} name-mismatches=${JSON.stringify(nameMismatches)}`);
    if (failures.length) {
      console.log(`FAIL (${failures.length})`);
      failures.forEach((failure) => console.log(`  ${failure}`));
      return 1;
    }

    // Exercise the same single-image flow a user takes after OCR: correct the
    // handful of CJK name glyphs, run server validation, then save with the
    // explicit human-confirmation/rating action.
    for (const expectedRow of expected.players) {
      const position = `${expectedRow.side}:${expectedRow.slot}`;
      await page.locator(`tr[data-position="${position}"] input[data-field="name"]`).fill(expectedRow.name);
    }
    await page.click('#match-server-preview');
    await page.waitForFunction(
      () => window.__unitexMatchOcr?.getState().preview !== null,
      null,
      { timeout: 15_000 }
    );
    const previewState = await page.evaluate(() => window.__unitexMatchOcr.getState());
    if (!previewState.preview?.ok) {
      failures.push(`server preview failed: ${JSON.stringify(previewState.preview)}`);
    } else {
      await page.check('#match-confirmed');
      await page.waitForFunction(
        () => document.querySelector('#match-save-rating')?.disabled === false,
        null,
        { timeout: 5_000 }
      );
      await page.click('#match-save-rating');
      await page.waitForSelector('#match-action-status a[href^="/matches/"]', { timeout: 15_000 });
      const saved = db.prepare('SELECT id, rating_updated FROM matches ORDER BY id DESC LIMIT 1').get();
      const playerCount = saved
        ? db.prepare('SELECT COUNT(*) AS count FROM match_players WHERE match_id = ?').get(saved.id).count
        : 0;
      const ratingCount = saved
        ? db.prepare('SELECT COUNT(*) AS count FROM player_ratings WHERE match_id = ?').get(saved.id).count
        : 0;
      if (!saved || saved.rating_updated !== 1 || playerCount !== 10 || ratingCount !== 10) {
        failures.push(`save/rating path incomplete: ${JSON.stringify({ saved, playerCount, ratingCount })}`);
      }
    }
    if (failures.length) {
      console.log(`FAIL (${failures.length})`);
      failures.forEach((failure) => console.log(`  ${failure}`));
      return 1;
    }
    console.log('PASS UniteAPI Match Details detection/normalized ROI/row extraction');
    console.log('PASS single-image preview/save/rating path');
    return 0;
  } finally {
    await browser.close();
    server.close();
    db.close();
  }
}

process.exitCode = await main();
