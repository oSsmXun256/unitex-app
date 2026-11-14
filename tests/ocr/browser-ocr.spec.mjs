/**
 * ブラウザOCR統合テスト(Playwright)。
 *
 * fixtureスクリーンショットを実際のChromium(WebGPU試行)に投入し、
 * OCR結果を expected JSON と比較して精度指標を出力する。
 * fixtureは sample01〜sample03 を自動ループする。
 *
 * 前提(無いfixtureペアは[SKIP]でスキップし、失敗にしない):
 *   - tests/ocr-fixtures/sampleNN.png        (個人情報のためgit管理外。手動配置)
 *   - tests/ocr-fixtures/sampleNN.expected.json
 *   - app/public/ocr/models/ + app/public/ocr/ort/  (npm run ocr:setup)
 *
 * 実行: npm run test:ocr:browser (node tests/ocr/browser-ocr.spec.mjs 単独実行も可)
 * 終了コード: 実行されたfixtureの重要フィールド(Player/Rank/WinRate/Battles/Wins/Losses)が
 * 全て許容誤差内なら0、それ以外は1。SKIPされたfixtureは終了コードに影響しない。
 *
 * REGISTER-E2E(REVIEW Blocker 1検証): sample01では OCR → #ocr-send-preview →
 * #btn-register による登録まで実行し、ブラウザ終了後に同一の一時SQLiteを
 * node:sqliteで直接読み、永続化(external_stats / external_pokemon_stats /
 * match_history_json / players / player_ratingsシード)を検証する。
 * sample01が実行されないか重要フィールドが失敗した場合は[SKIP]。
 *
 * NONCONTIGUOUS-E2E(マージゲート回帰): sample01のREGISTER-E2E後(サーバー起動中・
 * 同一ページ)に、手入力タブで3行(Legend + rank_points)をプレビューへ出し、
 * 中央行をプレビューから除外して dataset.index が [0,2] の非連続状態で
 * #btn-register できることを検証する。DB側では OCRプレイヤー + ManualA/ManualC の
 * 3件以上が登録され、除外された ManualB が作成されていないことを見る。
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE_DIR = path.join(ROOT, 'tests', 'ocr-fixtures');
const FIXTURE_NAMES = ['sample01', 'sample02', 'sample03'];

const CRITICAL_FIELDS = [
  { id: 'playerName', label: 'Player Name' },
  { id: 'rank', label: 'Rank' },
  { id: 'winRate', label: 'Win Rate' },
  { id: 'battles', label: 'Battles' },
  { id: 'wins', label: 'Wins' },
  { id: 'losses', label: 'Losses' },
];

function levenshtein(a, b) {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

function charAccuracy(expected, actual) {
  const e = String(expected ?? '');
  const a = String(actual ?? '');
  if (e === '' && a === '') return 1;
  return 1 - levenshtein(e, a) / Math.max(e.length, a.length, 1);
}

function numberEquals(expected, actual, tolerance = 0.05) {
  if (expected === null || expected === undefined) return actual === null || actual === undefined;
  return typeof actual === 'number' && Math.abs(actual - expected) <= tolerance;
}

function collectActualFields(normalized) {
  const fields = {};
  for (const [key, field] of Object.entries(normalized?.fields ?? {})) {
    fields[key] = { value: field.value, confidence: field.confidence, raw: field.raw };
  }
  return fields;
}

/** fixtureを1枚OCRへ投入し、結果確定(lastResultの更新)を待つ */
async function runOcr(page, pngPath, prevFinishedAt) {
  await page.setInputFiles('#ocr-file-input', pngPath);
  if (prevFinishedAt == null) {
    await page.waitForFunction(() => window.__unitexOcrLastResult != null, null, { timeout: 180_000 });
  } else {
    await page.waitForFunction(
      (prev) => window.__unitexOcrLastResult && window.__unitexOcrLastResult.ocrResult.meta.finishedAt !== prev,
      prevFinishedAt,
      { timeout: 180_000 }
    );
  }
  return page.evaluate(() => window.__unitexOcrLastResult);
}

async function evaluateFixture(page, fixture, tmpDir) {
  const { name, png } = fixture;
  const expected = JSON.parse(await readFile(fixture.expectedJson, 'utf8'));
  const exp = expected.expected;

  console.log(`\n########## fixture: ${name} (${expected.description ?? ''}) ##########`);

  let result = await runOcr(page, png, null);
  let prevFinishedAt = result.ocrResult.meta.finishedAt;

  // アンカー詳細(画面判定失敗時の診断用にも使う)
  for (const anchor of result.ocrResult.anchors) {
    console.log(`anchor ${anchor.regionKey}: "${anchor.text}" (conf ${Math.round(anchor.confidence * 100)}%)`);
  }
  console.log(`screen: score=${result.ocrResult.meta.screen.score} matched=${result.ocrResult.meta.screen.matched}/${result.ocrResult.meta.screen.total} supported=${result.ocrResult.meta.screen.supported}`);

  // 診断用に即座に保存(評価中のクラッシュでも残す)。fixture名を付けて衝突回避
  const resultPath = path.join(tmpDir, `ocr-last-result-${name}.json`);
  await writeFile(resultPath, JSON.stringify(result, null, 2));

  // ---- 評価 ----
  const normalized = result.normalized;
  const fields = collectActualFields(normalized);
  const rows = [];
  const failures = [];

  const addRow = (label, fieldId, expectedValue, actualValue, critical, tolerance) => {
    const field = fields[fieldId];
    let pass;
    if (expectedValue === null || expectedValue === undefined) {
      // null期待値はnull許容比較(actual側もnull/undefinedならpass)
      pass = actualValue === null || actualValue === undefined;
    } else if (typeof expectedValue === 'number') {
      pass = numberEquals(expectedValue, actualValue, tolerance ?? 0.05);
    } else {
      pass = String(actualValue ?? '') === String(expectedValue ?? '');
    }
    const accuracy = typeof expectedValue === 'string'
      ? charAccuracy(expectedValue, actualValue)
      : pass
        ? 1
        : 0;
    rows.push({
      label,
      fieldId,
      expected: expectedValue,
      actual: actualValue ?? null,
      confidence: field ? Math.round(field.confidence * 100) : null,
      accuracy: Number(accuracy.toFixed(3)),
      pass,
      critical,
    });
    if (critical && !pass) failures.push(label);
    return pass;
  };

  // Profile
  addRow('Player Name', 'playerName', exp.profile.name, fields.playerName?.value, true);
  addRow('Rank', 'rank', exp.profile.rankTier, fields.rank?.value, true);
  addRow('Rank text', 'rankText', exp.profile.rankText, fields.rank?.raw, false);
  // rankClass: Master/Legend等はClass表記が無いためnull許容(null同士ならpass)
  addRow('Rank Class', 'rankClass', exp.profile.rankClass ?? null, fields.rankClass?.value ?? null, false, 0.5);
  // rankPoints: expectedが非nullの時のみ比較(sample01はキー無し→スキップ)
  if (exp.profile.rankPoints != null) {
    addRow('Rank Points', 'rankPoints', exp.profile.rankPoints, fields.rankPoints?.value ?? null, false, 0.5);
  }
  addRow('UID', 'uid', exp.profile.uid, fields.uid?.value, false);
  addRow('Guild', 'guild', exp.profile.guild ?? null, fields.guild?.value ?? null, false);
  addRow('Favorite Pokémon', 'favoritePokemon', exp.profile.favoritePokemon, fields.favoritePokemon?.value, false);

  // Summary
  addRow('Win Rate', 'winRate', exp.summary.winRate, fields.winRate?.value, true, 0.051);
  addRow('Battles', 'battles', exp.summary.battles, fields.battles?.value, true, 0.5);
  addRow('Wins', 'wins', exp.summary.wins, fields.wins?.value, true, 0.5);
  addRow('Losses', 'losses', exp.summary.losses, fields.losses?.value, true, 0.5);
  addRow('MVP%', 'mvpRate', exp.summary.mvpRate, fields.mvpRate?.value, false, 0.051);
  addRow('MVPs', 'mvps', exp.summary.mvps, fields.mvps?.value, false, 0.5);
  addRow('Knockouts', 'knockouts', exp.summary.knockouts, fields.knockouts?.value, false, 0.5);
  addRow('Score', 'score', exp.summary.score, fields.score?.value, false, 0.5);

  // Streaks: 旧結合行(互換維持)+ スカラー行(normalizerは3スカラーとして追跡)
  const streakActual = fields.streakCurrent || fields.streakLoss || fields.streakBest
    ? `${fields.streakCurrent?.value ?? '?'}/${fields.streakLoss?.value ?? '?'}/${fields.streakBest?.value ?? '?'}`
    : (fields.streaks?.value
      ? `${fields.streaks.value.current}/${fields.streaks.value.loss}/${fields.streaks.value.best}`
      : null);
  addRow('Streak (C/L/B)', 'streaks', `${exp.summary.streakCurrent}/${exp.summary.streakLoss}/${exp.summary.streakBest}`,
    streakActual, false);
  addRow('Streak Current', 'streakCurrent', exp.summary.streakCurrent, fields.streakCurrent?.value ?? null, false, 0.5);
  addRow('Streak Loss', 'streakLoss', exp.summary.streakLoss, fields.streakLoss?.value ?? null, false, 0.5);
  addRow('Streak Best', 'streakBest', exp.summary.streakBest, fields.streakBest?.value ?? null, false, 0.5);

  // Season Pokémon(expected配列が非空の時のみ比較。未撮影fixtureの空配列はスキップ)
  exp.seasonPokemon.forEach((row, i) => {
    addRow(`Pokémon#${row.slot} name`, `season${row.slot}.name`, row.name, normalized.seasonPokemon?.[i]?.name, false);
    addRow(`Pokémon#${row.slot} games`, `season${row.slot}.games`, row.games, normalized.seasonPokemon?.[i]?.games, false, 0.5);
    addRow(`Pokémon#${row.slot} win%`, `season${row.slot}.winRate`, row.winRate, normalized.seasonPokemon?.[i]?.winRate, false, 0.051);
  });

  // Match History(expected配列が非空の時のみ比較。未撮影fixtureの空配列はスキップ)
  exp.matchHistory.forEach((row, i) => {
    const actual = normalized.matchHistory?.[i];
    addRow(`Match#${row.index} time`, `history${row.index}.relativeTime`, row.relativeTime, actual?.relativeTime, false);
    addRow(`Match#${row.index} map`, `history${row.index}.map`, row.map, actual?.map, false);
    addRow(`Match#${row.index} level`, `history${row.index}.level`, row.level, actual?.level, false, 0.5);
    addRow(`Match#${row.index} Top Value`, `history${row.index}.topValue`, row.topValue, actual?.topValue, false, 0.5);
    addRow(`Match#${row.index} Bottom Value`, `history${row.index}.bottomValue`, row.bottomValue, actual?.bottomValue, false, 0.5);
    addRow(`Match#${row.index} KO`, `history${row.index}.ko`, row.ko, actual?.ko, false, 0.5);
    addRow(`Match#${row.index} ASI`, `history${row.index}.assist`, row.assist, actual?.assist, false, 0.5);
    addRow(`Match#${row.index} INT`, `history${row.index}.interrupt`, row.interrupt, actual?.interrupt, false, 0.5);
  });

  // ---- レポート ----
  const timings = result.ocrResult.meta.timings;
  const meta = result.ocrResult.meta;
  console.log('\n===== OCR fixture evaluation =====');
  console.log(`backend:      ${meta.backendLabel}`);
  console.log(`model load:   ${(meta.modelLoadMs / 1000).toFixed(2)} s`);
  console.log(`screen detect:${(timings.screenMs / 1000).toFixed(2)} s (score ${meta.screen.score.toFixed(2)})`);
  console.log(`profile:      ${(timings.profileMs / 1000).toFixed(2)} s`);
  console.log(`summary:      ${(timings.summaryMs / 1000).toFixed(2)} s`);
  console.log(`season:       ${(timings.seasonMs / 1000).toFixed(2)} s`);
  console.log(`history:      ${(timings.historyMs / 1000).toFixed(2)} s`);
  console.log(`pipeline:     ${(meta.totalMs / 1000).toFixed(2)} s (wall ${(result.wallMs / 1000).toFixed(2)} s)`);
  console.log('\nfield                 expected            actual              conf  acc    pass');
  for (const row of rows) {
    const mark = row.pass ? 'ok' : (row.critical ? 'FAIL' : 'warn');
    console.log(
      `${row.label.padEnd(21).slice(0, 21)} ${String(row.expected).padEnd(19).slice(0, 19)} ${String(row.actual).padEnd(19).slice(0, 19)} ${String(row.confidence ?? '-').padStart(3)}%  ${row.accuracy.toFixed(2)}  ${mark}`
    );
  }
  const totalFields = rows.length;
  const passedFields = rows.filter((r) => r.pass).length;
  const numericRows = rows.filter((r) => typeof r.expected === 'number');
  const numericExact = numericRows.filter((r) => r.pass).length;
  const avgAccuracy = rows.reduce((sum, r) => sum + r.accuracy, 0) / totalFields;
  // 重要フィールドのみの失敗リスト(REGISTER-E2Eの実行可否判定に使用)
  const criticalFailures = rows.filter((r) => r.critical && !r.pass).map((r) => r.label);
  console.log('\n----- metrics -----');
  console.log(`Field Accuracy:        ${passedFields}/${totalFields} (${((passedFields / totalFields) * 100).toFixed(1)}%)`);
  console.log(`Numeric Exact Match:   ${numericExact}/${numericRows.length} (${numericRows.length ? ((numericExact / numericRows.length) * 100).toFixed(1) : '-'}%)`);
  console.log(`Avg Char Accuracy:     ${(avgAccuracy * 100).toFixed(1)}%`);
  console.log(`Critical failures:     ${failures.length === 0 ? 'none' : failures.join(', ')}`);

  // オーバーレイの確認用スクリーンショット(ローカル出力のみ)
  await page.evaluate(() => document.getElementById('ocr-debug-toggle').click());
  await page.waitForTimeout(300);
  const shotPath = path.join(tmpDir, `ocr-overlay-${name}.png`);
  await page.locator('.ocr-canvas-wrap').screenshot({ path: shotPath });
  console.log(`\noverlay screenshot: ${shotPath}`);

  // プレビュー統合フロー: OCR結果 → 既存プレビュー(サーバー側validation) → 登録はしない
  await page.click('#ocr-send-preview');
  await page.waitForSelector('#preview-table table', { timeout: 15_000 });
  const previewName = await page.$eval('#preview-table tbody tr:first-child input[data-field="name"]', (el) => el.value);
  const previewWinRate = await page.$eval('#preview-table tbody tr:first-child input[data-field="win_rate"]', (el) => el.value);
  const previewOk = previewName?.trim() === exp.profile.name && previewWinRate?.trim() === String(exp.summary.winRate);
  console.log(`preview integration: name="${previewName?.trim()}" win_rate="${previewWinRate?.trim()}" → ${previewOk ? 'ok' : 'FAIL'}`);
  if (!previewOk) failures.push('preview integration');

  // ---- REGISTER-E2E(ページ内パート): プレビュー → #btn-register → 登録完了待ち ----
  // sample01は Ultra + Class 5 で必須フィールド(name/uid/win_rate/battles)が揃うため
  // 現行validationで登録成功する。doRegisterの成功行は
  // `<span class="status-ok">登録成功: N件 (...)` とプレイヤー名を含まない
  // (名前が入るのは失敗行 `<span class="status-fail">失敗 #N <名前>: ...` のみ)。
  // そのため成功判定は status-ok の存在 + status-fail 0件で行う。
  let registeredPlayerName = null;
  if (name === 'sample01') {
    await page.click('#btn-register');
    await page.waitForFunction(
      () => Boolean(document.querySelector('#register-status .status-ok')?.textContent.includes('登録成功')),
      null,
      { timeout: 15_000 }
    );
    const registerFailLines = await page.$$eval(
      '#register-status .status-fail',
      (els) => els.map((el) => el.textContent.trim())
    );
    const registerOk = registerFailLines.length === 0;
    const registerStatusText = (await page.textContent('#register-status')).trim().replace(/\s+/g, ' ');
    console.log(`register click: status="${registerStatusText}" failLines=${JSON.stringify(registerFailLines)} → ${registerOk ? 'ok' : 'FAIL'}`);
    if (!registerOk) failures.push('register status');
    registeredPlayerName = previewName?.trim() ?? null;
  }

  // ---- クリーンナップ検証: 連続OCRで前回ImageBitmapが解放されること ----
  // (このChromiumのImageBitmapはclosedプロパティを持たないため、
  //  close後の width===0 で解放を検証する)
  console.log('\n----- cleanup checks -----');
  await page.evaluate(() => {
    window.__prevImg = window.__unitexOcrOverlay.image;
  });
  prevFinishedAt = await page.evaluate(() => window.__unitexOcrLastResult.ocrResult.meta.finishedAt);
  await runOcr(page, png, prevFinishedAt);
  const prevReleased = await page.evaluate(() => window.__prevImg.width === 0);
  const battlesSecondRun = await page.evaluate(() => window.__unitexOcrLastResult.normalized.summary.battles);
  const cleanupOk = prevReleased === true && battlesSecondRun === exp.summary.battles;
  console.log(`consecutive run: prev bitmap released=${prevReleased}, battles=${battlesSecondRun} → ${cleanupOk ? 'ok' : 'FAIL'}`);
  if (!cleanupOk) failures.push('consecutive run cleanup');

  // 例外経路: runRecがthrowしてもパイプライン内のImageBitmapが
  // finallyで解放されること。createImageBitmapをラップして
  // パイプラインが生成したビットマップのclose呼び出しを追跡する
  await page.evaluate(() => {
    const engineInstance = window.__unitexOcrEngine;
    engineInstance.runRec = () => Promise.reject(new Error('boom'));
    window.__bitmapLog = [];
    const orig = window.createImageBitmap.bind(window);
    window.__origCreateImageBitmap = orig;
    window.createImageBitmap = async (...args) => {
      const bmp = await orig(...args);
      const entry = { closeCalls: 0 };
      const origClose = bmp.close.bind(bmp);
      bmp.close = () => {
        entry.closeCalls += 1;
        return origClose();
      };
      window.__bitmapLog.push(entry);
      return bmp;
    };
  });
  await page.setInputFiles('#ocr-file-input', png);
  await page.waitForFunction(
    () => document.querySelector('#ocr-results .ocr-unsupported')?.textContent.includes('OCRに失敗しました'),
    null,
    { timeout: 60_000 }
  );
  const exceptionCheck = await page.evaluate(() => {
    const log = window.__bitmapLog;
    window.createImageBitmap = window.__origCreateImageBitmap;
    window.__unitexOcrEngine.runRecOwnPropertyRemoved = delete window.__unitexOcrEngine.runRec;
    return {
      created: log.length,
      // log[0]=overlay用, log[1]=パイプライン用。パイプライン分がclose済みか
      pipelineBitmapClosed: log.length >= 2 ? log[1].closeCalls >= 1 : false,
    };
  });
  const exceptionOk = exceptionCheck.created >= 2 && exceptionCheck.pipelineBitmapClosed;
  console.log(
    `exception path: bitmaps=${exceptionCheck.created}, pipeline bitmap closed=${exceptionCheck.pipelineBitmapClosed} → ${exceptionOk ? 'ok' : 'FAIL'}`
  );
  if (!exceptionOk) failures.push('exception path cleanup');

  // 復旧: 例外解消後も連続実行でき、結果が壊れていないこと
  prevFinishedAt = await page.evaluate(() => window.__unitexOcrLastResult.ocrResult.meta.finishedAt);
  await runOcr(page, png, prevFinishedAt);
  const recoveredBattles = await page.evaluate(() => window.__unitexOcrLastResult.normalized.summary.battles);
  const recoveredOk = recoveredBattles === exp.summary.battles;
  console.log(`recovery run: battles=${recoveredBattles} → ${recoveredOk ? 'ok' : 'FAIL'}`);
  if (!recoveredOk) failures.push('recovery run');

  // 実backendがdebug JSON(meta.backends)に記録されていること
  const backendsRecorded = await page.evaluate(() => window.__unitexOcrLastResult.ocrResult.meta.backends);
  const backendsOk =
    backendsRecorded && ['webgpu', 'wasm'].includes(backendsRecorded.det) && ['webgpu', 'wasm'].includes(backendsRecorded.rec);
  console.log(`backends recorded: ${JSON.stringify(backendsRecorded)} → ${backendsOk ? 'ok' : 'FAIL'}`);
  if (!backendsOk) failures.push('backends recording');

  // DebugOverlay.disposeでリソースが解放されること
  await page.evaluate(() => window.__unitexOcrOverlay.dispose());
  const overlayDisposed = await page.evaluate(
    () => window.__unitexOcrOverlay.image === null && window.__unitexOcrOverlay.regions.length === 0
  );
  console.log(`overlay dispose: ${overlayDisposed ? 'ok' : 'FAIL'}`);
  if (!overlayDisposed) failures.push('overlay dispose');

  // 結果JSON(ローカル出力のみ・サーバー送信なし)
  console.log(`full result JSON:   ${resultPath}`);

  return {
    name,
    ok: failures.length === 0,
    failures,
    criticalFailures,
    playerName: registeredPlayerName,
    metrics: { totalFields, passedFields, numericExact, numericTotal: numericRows.length, avgAccuracy },
  };
}

/**
 * REGISTER-E2E(DBパート): ブラウザ終了後に登録先の一時SQLiteを直接開き、
 * OCR→プレビュー→#btn-register フローの永続化を検証する(REVIEW Blocker 1)。
 * sample01の期待値(テストギルド / Reshiram / Ultra Class 5)は
 * tests/ocr-fixtures/sample01.expected.json と一致させる。
 * @param {string[]} extraPlayerNames NONCONTIGUOUS-E2Eで追加登録される
 *   手入力プレイヤー名(実行されない場合は空配列)。playersの件数/名前検証に含める。
 * @returns {Promise<boolean>} 全アサーション成功時true
 */
async function verifyRegistrationPersistence(dbPath, playerName, extraPlayerNames = []) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  const failedChecks = [];
  const check = (label, pass, detail = '') => {
    console.log(`${pass ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` | ${detail}` : ''}`);
    if (!pass) failedChecks.push(label);
  };
  /** 数値アサーション(tolerance省略時は厳密一致)。DB側はTEXT/REAL/INTEGER混在を Number() で正規化。
   *  注意: Number(null)/Number('') は 0 になるため、NULL/空は常に失敗扱いにする。 */
  const checkNum = (label, actual, expected, tolerance = 0) => {
    const value = actual == null || actual === '' ? NaN : Number(actual);
    check(label, Number.isFinite(value) && Math.abs(value - expected) <= tolerance, `expected=${expected} got=${String(actual)}`);
  };

  console.log('\n===== REGISTER-E2E: DB persistence =====');
  console.log(`db: ${dbPath}`);
  try {
    // players: sample01のOCR登録1件 + NONCONTIGUOUS-E2Eの手入力登録(あれば)
    const players = db.prepare('SELECT * FROM players ORDER BY id ASC').all();
    const expectedPlayerCount = 1 + extraPlayerNames.length;
    check(
      `players: row count = ${expectedPlayerCount}`,
      players.length === expectedPlayerCount,
      `count=${players.length} names=${JSON.stringify(players.map((p) => p.unite_name))}`
    );
    const dbPlayerNames = players.map((p) => p.unite_name);
    for (const expectedName of [playerName, ...extraPlayerNames]) {
      check(
        `players: unite_name = ${expectedName}`,
        dbPlayerNames.includes(expectedName),
        `names=${JSON.stringify(dbPlayerNames)}`
      );
    }
    const player = players.find((p) => p.unite_name === playerName) ?? null;

    // external_stats: 登録1回なのでsnapshotも1件
    const statsRows = player
      ? db.prepare('SELECT * FROM external_stats WHERE player_id = ? ORDER BY id ASC').all(player.id)
      : [];
    check('external_stats: snapshot row count = 1', statsRows.length === 1, `count=${statsRows.length}`);
    const stats = statsRows[statsRows.length - 1] ?? null;
    if (stats) {
      check('external_stats: guild = テストギルド', stats.guild === 'テストギルド', `got=${JSON.stringify(stats.guild)}`);
      check(
        'external_stats: favorite_pokemon = Reshiram',
        stats.favorite_pokemon === 'Reshiram',
        `got=${JSON.stringify(stats.favorite_pokemon)}`
      );
      checkNum('external_stats: rank_class = 5', stats.rank_class, 5);
      check('external_stats: rank = Ultra', stats.rank === 'Ultra', `got=${JSON.stringify(stats.rank)}`);
      checkNum('external_stats: streak_current = 0', stats.streak_current, 0);
      checkNum('external_stats: streak_loss = 3', stats.streak_loss, 3);
      checkNum('external_stats: streak_best = 7', stats.streak_best, 7);
      checkNum('external_stats: wins = 47', stats.wins, 47);
      checkNum('external_stats: losses = 65', stats.losses, 65);
      checkNum('external_stats: mvp_rate ≈ 25.9', stats.mvp_rate, 25.9, 0.05);
      checkNum('external_stats: knockouts = 516', stats.knockouts, 516);
      checkNum('external_stats: score = 6970', stats.score, 6970);

      // external_pokemon_stats: 同一snapshotに5行(slot 1..5)
      const pokeRows = db
        .prepare('SELECT * FROM external_pokemon_stats WHERE external_stats_id = ? ORDER BY slot ASC')
        .all(Number(stats.id));
      check('external_pokemon_stats: row count = 5', pokeRows.length === 5, `count=${pokeRows.length}`);
      const expectedPokemonNames = ['Reshiram', 'Gengar', 'Pikachu', 'Zacian', 'Lapras'];
      expectedPokemonNames.forEach((expectedName, i) => {
        const row = pokeRows[i];
        check(
          `external_pokemon_stats: slot ${i + 1} = ${expectedName}`,
          row != null && Number(row.slot) === i + 1 && row.pokemon_name === expectedName,
          row ? `got slot=${row.slot} name=${JSON.stringify(row.pokemon_name)}` : 'row missing'
        );
      });

      // match_history_json: 中立命名(topValue/bottomValue)のまま5件保存
      let history = null;
      try {
        history = stats.match_history_json != null ? JSON.parse(stats.match_history_json) : null;
      } catch {
        history = null;
      }
      check(
        'match_history_json: parses to array of 5',
        Array.isArray(history) && history.length === 5,
        `got=${history === null ? 'null/unparsable' : `length=${history.length}`}`
      );
      if (Array.isArray(history)) {
        history.forEach((entry, i) => {
          const numericOk =
            entry != null &&
            typeof entry.topValue === 'number' && Number.isFinite(entry.topValue) &&
            typeof entry.bottomValue === 'number' && Number.isFinite(entry.bottomValue);
          check(
            `match_history[${i}]: topValue/bottomValue numeric`,
            numericOk,
            `topValue=${JSON.stringify(entry?.topValue)} bottomValue=${JSON.stringify(entry?.bottomValue)}`
          );
        });
      }
    }

    // player_ratings: 新規登録時にランクからシードされる(Ultra C5 → mu>25)
    const ratingRows = player
      ? db.prepare('SELECT * FROM player_ratings WHERE player_id = ? AND is_current = 1 ORDER BY id DESC').all(player.id)
      : [];
    check('player_ratings: seeded current row exists', ratingRows.length >= 1, `count=${ratingRows.length}`);
    const mu = ratingRows.length > 0 ? Number(ratingRows[0].mu) : NaN;
    check('player_ratings: mu > 25', Number.isFinite(mu) && mu > 25, `mu=${ratingRows.length > 0 ? String(mu) : '-'}`);
  } finally {
    db.close();
  }

  if (failedChecks.length === 0) {
    console.log('REGISTER-E2E: PASS (external_stats / external_pokemon_stats / match_history_json verified)');
    return true;
  }
  console.log(`REGISTER-E2E: FAIL (${failedChecks.length} assertions failed: ${failedChecks.join(', ')})`);
  return false;
}

/**
 * NONCONTIGUOUS-E2E(ページパート): 手入力タブで3行入力→プレビュー→中央行を
 * プレビューから除外(除外ボタン)→ dataset.index が [0,2] の非連続のまま
 * #btn-register で登録できることを検証するマージゲート回帰。
 * preview行の除外は import-page.js の「除外」ボタン(各行末尾のtd内)で行う。
 * 手入力フォーム側の .remove-row はfieldset自体の削除であり、プレビュー行の
 * indexは変化しないため本回帰では使わない。
 * @returns {Promise<boolean>} 全ステップ成功時true
 */
async function runManualNonContiguousE2E(page) {
  console.log('\n===== NONCONTIGUOUS-E2E: manual flow (gapped preview indices) =====');
  const failures = [];
  const step = (label, pass, detail = '') => {
    console.log(`${pass ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` | ${detail}` : ''}`);
    if (!pass) failures.push(label);
    return pass;
  };

  // Step 1: 手入力タブへ切り替え、3行分(name/rank=Legend/rank_points)を入力してプレビューへ
  await page.click('#tab-manual');
  const initialRowCount = await page.locator('#rows fieldset').count();
  for (let i = initialRowCount; i < 3; i += 1) await page.click('#btn-add-row');
  const manualRows = [
    { name: 'ManualA', rank_points: '1500' },
    { name: 'ManualB', rank_points: '1600' },
    { name: 'ManualC', rank_points: '1700' },
  ];
  const fieldsets = page.locator('#rows fieldset');
  for (let i = 0; i < manualRows.length; i += 1) {
    const row = fieldsets.nth(i);
    await row.locator('input[name="name"]').fill(manualRows[i].name);
    await row.locator('select[name="rank"]').selectOption('Legend');
    await row.locator('input[name="rank_points"]').fill(manualRows[i].rank_points);
  }
  await page.click('#btn-preview-rows');
  await page.waitForFunction(
    () => {
      const trs = Array.from(document.querySelectorAll('#preview-table tbody tr'));
      return (
        trs.length === 3 &&
        trs.some((tr) => tr.querySelector('input[data-field="name"]')?.value === 'ManualA')
      );
    },
    null,
    { timeout: 15_000 }
  );
  const indicesBefore = await page.$$eval('#preview-table tbody tr', (trs) => trs.map((tr) => tr.dataset.index));
  step(
    'preview: 3 rows with contiguous indices [0,1,2]',
    JSON.stringify(indicesBefore) === JSON.stringify(['0', '1', '2']),
    `indices=${JSON.stringify(indicesBefore)}`
  );

  // Step 2: 中央行(index=1)をプレビューから除外 → [0,2] の非連続indexが残る
  await page.click('#preview-table tbody tr[data-index="1"] td:last-child button');
  const indicesAfter = await page.$$eval('#preview-table tbody tr', (trs) => trs.map((tr) => tr.dataset.index));
  step(
    'after remove: 2 rows remain, indices=[0,2]',
    indicesAfter.length === 2 &&
      JSON.stringify([...indicesAfter].sort()) === JSON.stringify(['0', '2']),
    `indices=${JSON.stringify(indicesAfter)}`
  );

  // Step 3: 非連続indexのまま登録 → 登録成功: 2件(status-okあり/status-failなし)
  await page.click('#btn-register');
  await page.waitForFunction(
    () => Boolean(document.querySelector('#register-status .status-ok')?.textContent.includes('登録成功')),
    null,
    { timeout: 15_000 }
  );
  const registerFailLines = await page.$$eval(
    '#register-status .status-fail',
    (els) => els.map((el) => el.textContent.trim())
  );
  const registerOkText = await page.$eval('#register-status .status-ok', (el) => el.textContent.trim());
  step(
    'register: 登録成功 2件, no status-fail',
    registerFailLines.length === 0 && registerOkText.includes('登録成功: 2件'),
    `status="${registerOkText}" failLines=${JSON.stringify(registerFailLines)}`
  );

  if (failures.length === 0) return true;
  console.log(`NONCONTIGUOUS-E2E: FAIL (page flow steps failed: ${failures.join(', ')})`);
  return false;
}

/**
 * NONCONTIGUOUS-E2E(DBパート): ブラウザ終了後に同一の一時SQLiteを開き、
 * 非連続index([0,2])の登録結果を検証する。OCRプレイヤー + ManualA/ManualC の
 * 3件以上が存在し、除外された ManualB が作成されていないこと。
 * @returns {Promise<boolean>} 全アサーション成功時true
 */
async function verifyNonContiguousDbRows(dbPath, ocrPlayerName) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  const failedChecks = [];
  const check = (label, pass, detail = '') => {
    console.log(`${pass ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` | ${detail}` : ''}`);
    if (!pass) failedChecks.push(label);
  };

  console.log('\n===== NONCONTIGUOUS-E2E: DB persistence =====');
  try {
    const players = db.prepare('SELECT * FROM players ORDER BY id ASC').all();
    const names = players.map((p) => p.unite_name);
    check(
      `players: count >= 3 (OCR + ManualA + ManualC)`,
      players.length >= 3,
      `count=${players.length} names=${JSON.stringify(names)}`
    );
    for (const expectedName of [ocrPlayerName, 'ManualA', 'ManualC']) {
      check(
        `players: ${expectedName} registered`,
        names.includes(expectedName),
        `names=${JSON.stringify(names)}`
      );
    }
    check(
      'players: ManualB absent (removed middle row was not created)',
      !names.includes('ManualB'),
      `names=${JSON.stringify(names)}`
    );
  } finally {
    db.close();
  }

  if (failedChecks.length === 0) {
    console.log('NONCONTIGUOUS-E2E: PASS (indices [0,2] registered)');
    return true;
  }
  console.log(`NONCONTIGUOUS-E2E: FAIL (${failedChecks.length} assertions failed: ${failedChecks.join(', ')})`);
  return false;
}

async function main() {
  // グローバル前提(モデル/ORT): 無ければ全fixture実行不可なので全体SKIP(終了コード0)
  const globalMissing = [
    !existsSync(path.join(ROOT, 'app', 'public', 'ocr', 'models', 'det.onnx')) && 'app/public/ocr/models/det.onnx',
    !existsSync(path.join(ROOT, 'app', 'public', 'ocr', 'models', 'rec.onnx')) && 'app/public/ocr/models/rec.onnx',
    !existsSync(path.join(ROOT, 'app', 'public', 'ocr', 'ort', 'ort.webgpu.min.js')) && 'app/public/ocr/ort/ort.webgpu.min.js',
  ].filter(Boolean);
  if (globalMissing.length > 0) {
    console.log('[SKIP] browser OCR test requires:');
    for (const item of globalMissing) console.log(`  - ${item}`);
    console.log('npm run ocr:setup で取得してください。');
    return 0;
  }

  // fixtureペアの可用性判定(png と expected json の両方が揃ったものだけ実行)
  const available = [];
  const skipped = [];
  for (const name of FIXTURE_NAMES) {
    const fixture = {
      name,
      png: path.join(FIXTURE_DIR, `${name}.png`),
      expectedJson: path.join(FIXTURE_DIR, `${name}.expected.json`),
    };
    if (!existsSync(fixture.png)) {
      skipped.push(`${name} (${fixture.png} が無い。tests/ocr-fixtures/README.md を参照して配置してください)`);
      continue;
    }
    if (!existsSync(fixture.expectedJson)) {
      skipped.push(`${name} (${fixture.expectedJson} が無い)`);
      continue;
    }
    available.push(fixture);
  }
  for (const reason of skipped) console.log(`[SKIP] ${reason}`);
  if (available.length === 0) {
    console.log('[SKIP] 実行可能なfixtureペア(png + expected json)が1組も無いため終了します。');
    return 0;
  }

  // サーバー起動(一時DB)
  const tmpDir = path.join(os.tmpdir(), `unitex-ocr-test-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });
  const dbPath = path.join(tmpDir, 'test.sqlite3'); // REGISTER-E2Eの永続化検証でも使用
  process.env.UNITEX_DB_PATH = dbPath;
  const { startServer } = await import(pathToFileURL(path.join(ROOT, 'app', 'index.js')).href);
  const { server } = startServer({ port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  let browser;
  let sample01Result = null; // REGISTER-E2Eの実行可否判定用
  let noncontigStatus = 'skipped'; // 'skipped' | 'ok' | 'fail'(NONCONTIGUOUS-E2Eのページパート結果)
  let overallFail = false;
  try {
    browser = await chromium.launch({
      headless: true,
      channel: 'chromium', // headless shellではなくフルChromium(new headless)でWebGPUを試す
      args: process.env.UNITEX_OCR_FORCE_CPU ? ['--disable-webgpu'] : ['--enable-unsafe-webgpu'],
    });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    if (process.env.UNITEX_OCR_FORCE_CPU) {
      // CPU fallback計測: navigator.gpuを無効化してWASMパスを強制する
      await context.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined });
      });
    }
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[browser:console.error] ${msg.text()}`);
    });
    page.on('pageerror', (error) => console.log(`[browser:pageerror] ${error.message}`));

    await page.goto(`http://localhost:${port}/players/import`, { waitUntil: 'domcontentloaded' });
    await page.click('#tab-ocr');

    // エンジン初期化(初回はモデルロード+GPUコンパイルで時間がかかる)。全fixtureで使い回す
    console.log('waiting for OCR engine init...');
    await page.waitForFunction(
      () => document.getElementById('ocr-engine-status')?.classList.contains('engine-ready'),
      null,
      { timeout: 180_000 }
    );
    const backendLabel = await page.textContent('#ocr-engine-status');
    console.log(`backend: ${backendLabel.trim()}`);

    // 各fixtureを実行(1組でも失敗したら全体fail)
    const results = [];
    for (const fixture of available) {
      const result = await evaluateFixture(page, fixture, tmpDir);
      results.push(result);
      if (fixture.name === 'sample01') sample01Result = result;
    }

    // ---- 全体サマリ ----
    console.log('\n===== overall summary =====');
    console.log(`fixtures: ran=${results.length}, skipped=${skipped.length}/${FIXTURE_NAMES.length}`);
    const totalRows = results.reduce((sum, r) => sum + r.metrics.totalFields, 0);
    const totalPassed = results.reduce((sum, r) => sum + r.metrics.passedFields, 0);
    const failedFixtures = results.filter((r) => !r.ok);
    for (const r of results) {
      const m = r.metrics;
      console.log(
        `${r.name}: ${r.ok ? 'PASS' : 'FAIL'} Field Accuracy ${m.passedFields}/${m.totalFields} (${((m.passedFields / m.totalFields) * 100).toFixed(1)}%), Avg Char Accuracy ${(m.avgAccuracy * 100).toFixed(1)}%${r.failures.length ? `, failures: ${r.failures.join(', ')}` : ''}`
      );
    }
    console.log(`aggregate: Field Accuracy ${totalPassed}/${totalRows} (${totalRows ? ((totalPassed / totalRows) * 100).toFixed(1) : '-'}%)`);
    if (failedFixtures.length > 0) {
      console.log(`OVERALL: FAIL (failed fixtures: ${failedFixtures.map((r) => r.name).join(', ')})`);
      overallFail = true;
    } else {
      console.log('OVERALL: PASS');
    }

    // ---- MANUAL-FLOW NON-CONTIGUOUS E2E(マージゲート回帰): ページパート ----
    // Guard: REGISTER-E2Eと同じく、sample01が実行され重要フィールド(Player/Rank/
    // WinRate/Battles/Wins/Losses)が全て許容誤差内のときだけ実行。
    // サーバーteardown前に同一ページ/サーバーを再利用する。
    if (sample01Result == null || sample01Result.criticalFailures.length > 0) {
      const reason =
        sample01Result == null
          ? 'sample01 did not run'
          : `sample01 critical fields failed: ${sample01Result.criticalFailures.join(', ')}`;
      console.log(`[SKIP] noncontiguous-e2e (${reason})`);
    } else {
      const pageOk = await runManualNonContiguousE2E(page).catch((error) => {
        console.log(`NONCONTIGUOUS-E2E: FAIL (unexpected error: ${error.message})`);
        return false;
      });
      noncontigStatus = pageOk ? 'ok' : 'fail';
      if (!pageOk) overallFail = true;
    }
  } finally {
    if (browser) await browser.close();
    server.close();
    // tmpDirは診断用に残す(OS一時ディレクトリのため放置してよい)
  }

  // ---- REGISTER-E2E(DBパート): ブラウザ終了後に同一の一時SQLiteを直接検証する ----
  // Guard: sample01が実行され、かつ重要フィールド(Player/Rank/WinRate/Battles/Wins/Losses)
  // が全て許容誤差内のときだけ実行。それ以外は失敗にせず[SKIP]。
  if (sample01Result == null || sample01Result.criticalFailures.length > 0) {
    const reason =
      sample01Result == null
        ? 'sample01 did not run'
        : `sample01 critical fields failed: ${sample01Result.criticalFailures.join(', ')}`;
    console.log(`[SKIP] register-e2e (${reason})`);
  } else {
    const persistenceOk = await verifyRegistrationPersistence(
      dbPath,
      sample01Result.playerName,
      noncontigStatus === 'ok' ? ['ManualA', 'ManualC'] : []
    ).catch((error) => {
      console.log(`REGISTER-E2E: FAIL (unexpected error: ${error.message})`);
      return false;
    });
    if (!persistenceOk) overallFail = true;
  }

  // ---- NONCONTIGUOUS-E2E(DBパート): ページパート成功時のみ、同一の一時SQLiteで
  // 非連続index([0,2])登録の永続化を検証する。ページパート失敗時は既に
  // labeled FAIL + exit 1済み。
  if (noncontigStatus === 'ok') {
    const noncontigDbOk = await verifyNonContiguousDbRows(dbPath, sample01Result.playerName).catch((error) => {
      console.log(`NONCONTIGUOUS-E2E: FAIL (unexpected error: ${error.message})`);
      return false;
    });
    if (!noncontigDbOk) overallFail = true;
  }
  return overallFail ? 1 : 0;
}

process.exitCode = await main();
