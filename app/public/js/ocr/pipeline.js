/**
 * OCRパイプライン全体制御。
 *
 * Full Screenshot
 *   → Screen Detector (アンカー照合、対応画面か検証)
 *   → Region Detector / ROI (相対ROI定義を画像サイズへスケール)
 *   → Field-specific OCR (重要フィールドはマルチ候補アンサンブル、
 *     それ以外は数字whitelist付きCTC+低信頼時det再試行)
 *   → Rank zone / Match History 動的行検出 (detベース)
 *   → Parser / Normalizer (既存import schemaへ)
 *   → Validation (クロスバリデーション + サーバー側 core/validation.js)
 *
 * 画像そのものは一切サーバーへ送信しない(privacy)。
 */

import {
  REGIONS,
  REGION_GROUPS,
  padPixelBox,
  clampPixelBox,
  DEFAULT_PAD,
  TIGHT_PAD,
  HISTORY_ZONE_REL,
} from './regions.js';
import {
  detectProfileLayout,
  toProfilePixelBox,
  profilePixelBoxToRel,
} from './profile-layout.js';
import { cropRegion, canvasToDetInput, canvasToRecInput, WHITELISTS, releaseWorkCanvas } from './preprocess.js';
import { extractBoxes, mapBoxesToSource } from './det-postprocess.js';
import { decodeCtc, buildAllowedMask } from './ctc-decode.js';
import { scoreScreenAnchors, isSupportedScreen } from './screen-detector.js';
import { normalizeOcrResult } from './normalizer.js';
import { matchPokemonName } from './pokemon-list.js';
import {
  readMpLine,
  parseRankZone,
  RANK_ZONE_REGEXES,
  cleanZoneLine,
  MP_POINT_TIERS,
  selectMpCandidateBoxes,
  selectMpPoint,
  isValidMpDigitsText,
} from './rank-zone.js';
import { selectBestCandidate, pickDetCandidate } from './ensemble.js';
import {
  clusterIntoRows,
  rowQuality,
  deriveRowRoi,
  plausibleRows,
  MIN_ROW_QUALITY,
} from './history-rows.js';

/** recの低信頼判定しきい値。これを下回ったらdetによる再試行 */
const LINE_RETRY_CONFIDENCE = 0.6;

/** アンサンブルを適用する重要フィールド(rank zoneとMP行は専用経路) */
const ENSEMBLE_FIELDS = new Set([
  'profile-name',
  'profile-uid',
  'summary-win-rate',
  'summary-mvp-rate',
  'summary-battles',
  'summary-wins',
  'summary-losses',
  'summary-mvps',
  'summary-knockouts',
  'summary-score',
]);

/** 動的history行検出で受け入れる最小行数(これ未満なら固定Yへフォールバック) */
const MIN_DYNAMIC_HISTORY_ROWS = 2;
/** 動的history行検出の最大行数 */
const MAX_HISTORY_ROWS = 5;
/** MP数値再読み取り用ホワイトリスト外の共通パッド比(x2・クランプ付き) */
const WIDE_PAD = Object.freeze({ xRatio: DEFAULT_PAD.xRatio * 2, yRatio: DEFAULT_PAD.yRatio * 2, minPx: 2 });

function layoutScope(regionKey) {
  if (regionKey.startsWith('season-')) return 'season';
  if (regionKey.startsWith('history-')) return 'history';
  return null;
}

/**
 * 共有作業canvasでcropしrecデコードする(呼び出し毎に上書きされるため
 * 次のcropの前に必ずテンソルへ消費すること)。
 */
async function decodeCrop(engine, bitmap, box, whitelist, { contrastBoost = false } = {}) {
  const crop = cropRegion(bitmap, box);
  const input = canvasToRecInput(crop, { contrastBoost });
  const { logits, frames, classes, ms } = await engine.runRec(input.data, input.width);
  const mask = buildAllowedMask(engine.labels, whitelist);
  const decoded = decodeCtc(logits, frames, classes, engine.labels, mask);
  return { ...decoded, ms };
}

/** crop領域へdetを実行しソース座標系のボックスへ写像する */
async function detBoxesForCrop(engine, bitmap, pixelBox, timings) {
  const crop = cropRegion(bitmap, pixelBox);
  const detInput = canvasToDetInput(crop);
  const det = await engine.runDet(detInput.data, detInput.width, detInput.height);
  timings.detMs += det.ms;
  return extractBoxes(det.probMap, det.height, det.width).map((box) =>
    mapBoxesToSource([box], { x: pixelBox.x, y: pixelBox.y, scaleX: detInput.scaleX, scaleY: detInput.scaleY })[0]
  );
}

/** det-assisted: ROI内テキスト行ボックスのうち最良の1候補を返す(無ければnull) */
async function detAssistedBest(engine, bitmap, pixelBox, imageSize, whitelist, timings) {
  const boxes = await detBoxesForCrop(engine, bitmap, pixelBox, timings);
  const candidates = [];
  for (const box of boxes.slice(0, 8)) {
    const subBox = clampPixelBox(
      {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      },
      imageSize.width,
      imageSize.height
    );
    if (subBox.width < 4 || subBox.height < 4) continue;
    const sub = await decodeCrop(engine, bitmap, subBox, whitelist);
    timings.recMs += sub.ms;
    candidates.push({ ...sub, box: subBox });
  }
  if (!candidates.length) return null;
  // decodeCtc候補はconfidence単独で選ぶ(スコアフィールドを持たないproduction形状)。
  return pickDetCandidate(candidates);
}

/**
 * 単一ROIを読む(line mode: crop → rec直接)。
 * altBoxを持つ領域(レベルバッジ等、行タイプで縦位置が変わるもの)は
 * 両方の候補位置を読んでconfidenceが高い方を採用する。
 * 低信頼のときはdet-assistedで再試行する。
 */
async function readRegion(engine, bitmap, regionKey, region, imageSize) {
  const scope = layoutScope(regionKey);
  const toPixel = (relBox) =>
    padPixelBox(toProfilePixelBox(relBox, imageSize.width, imageSize.height, imageSize.layout, scope), imageSize.width, imageSize.height, region.pad);
  const pixelBox = toPixel(region.box);
  const altPixelBox = region.altBox ? toPixel(region.altBox) : null;
  const whitelist = WHITELISTS[region.mode] ?? null;

  const timings = { recMs: 0, detMs: 0 };
  const started = performance.now();

  let result = await decodeCrop(engine, bitmap, pixelBox, whitelist);
  timings.recMs += result.ms;
  let method = 'line';
  let resultBox = pixelBox;

  if (altPixelBox) {
    const alt = await decodeCrop(engine, bitmap, altPixelBox, whitelist);
    timings.recMs += alt.ms;
    if (alt.confidence > result.confidence && alt.text.length >= result.text.length) {
      result = alt;
      resultBox = altPixelBox;
      method = 'line-alt';
    }
  }

  if (result.confidence < LINE_RETRY_CONFIDENCE) {
    // det-assisted再試行: ROI内のテキスト行を検出してからrecする
    const best = await detAssistedBest(engine, bitmap, pixelBox, imageSize, whitelist, timings);
    if (best && best.confidence > result.confidence) {
      result = best;
      resultBox = best.box;
      method = 'det';
    }
  }

  return {
    regionKey,
    label: region.label,
    mode: region.mode,
    anchor: region.anchor ?? null,
    text: result.text.trim(),
    confidence: result.confidence,
    alternatives: result.alternatives ?? [],
    method,
    box: resultBox,
    timings,
    totalMs: performance.now() - started,
  };
}

/**
 * 重要フィールド用マルチ候補アンサンブル:
 * C1 standard pad / C2 tight pad / C3 wide pad / C4 contrast boost /
 * C5 det-assisted最良sub-box。各候補は共有canvasを即時消費してから次へ進む。
 * 候補全容と採用sourceをregionValueへ記録する。
 */
async function readRegionEnsemble(engine, bitmap, regionKey, region, imageSize) {
  const whitelist = WHITELISTS[region.mode] ?? null;
  const pad = region.pad ?? DEFAULT_PAD;
  const baseBox = toProfilePixelBox(region.box, imageSize.width, imageSize.height, imageSize.layout, layoutScope(regionKey));
  const standardBox = padPixelBox(baseBox, imageSize.width, imageSize.height, pad);
  const tightBox = padPixelBox(baseBox, imageSize.width, imageSize.height, TIGHT_PAD);
  const wideBox = padPixelBox(
    baseBox,
    imageSize.width,
    imageSize.height,
    { xRatio: pad.xRatio * 2, yRatio: pad.yRatio * 2, minPx: Math.max(pad.minPx, 2) }
  );

  const started = performance.now();
  const timings = { recMs: 0, detMs: 0 };
  const candidates = [];

  const attempt = async (box, source, opts = {}) => {
    const decoded = await decodeCrop(engine, bitmap, box, whitelist, opts);
    timings.recMs += decoded.ms;
    candidates.push({
      text: decoded.text.trim(),
      confidence: decoded.confidence,
      alternatives: decoded.alternatives ?? [],
      box,
      source,
    });
  };

  await attempt(standardBox, 'standard');
  await attempt(tightBox, 'tight');
  await attempt(wideBox, 'wide');
  await attempt(standardBox, 'contrast', { contrastBoost: true });

  const detBest = await detAssistedBest(engine, bitmap, standardBox, imageSize, whitelist, timings);
  if (detBest) {
    candidates.push({
      text: detBest.text.trim(),
      confidence: detBest.confidence,
      alternatives: detBest.alternatives ?? [],
      box: detBest.box,
      source: 'det',
    });
  }

  const chosen = selectBestCandidate(candidates, { mode: region.mode });
  const winner =
    chosen ?? { text: '', confidence: 0, alternatives: [], box: standardBox, source: 'standard' };

  return {
    regionKey,
    label: region.label,
    mode: region.mode,
    anchor: region.anchor ?? null,
    text: winner.text,
    confidence: winner.confidence,
    alternatives: winner.alternatives ?? [],
    method: `ensemble:${winner.source}`,
    box: winner.box ?? standardBox,
    candidates,
    chosenSource: winner.source,
    timings,
    totalMs: performance.now() - started,
  };
}

/** 複数行ROI(multiLine)を読む: detで行検出 → y順に結合 */
async function readMultiLineRegion(engine, bitmap, regionKey, region, imageSize) {
  const pixelBox = padPixelBox(
    toProfilePixelBox(region.box, imageSize.width, imageSize.height, imageSize.layout, layoutScope(regionKey)),
    imageSize.width,
    imageSize.height,
    region.pad
  );
  const started = performance.now();
  const timings = { recMs: 0, detMs: 0 };

  const boxes = await detBoxesForCrop(engine, bitmap, pixelBox, timings);

  const lines = [];
  for (const box of boxes.slice(0, 12)) {
    const subBox = clampPixelBox(
      {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      },
      imageSize.width,
      imageSize.height
    );
    if (subBox.width < 4 || subBox.height < 4) continue;
    const decoded = await decodeCrop(engine, bitmap, subBox, null);
    timings.recMs += decoded.ms;
    if (decoded.text.trim()) {
      lines.push({ text: decoded.text.trim(), confidence: decoded.confidence, box: subBox });
    }
  }

  const text = lines.map((line) => line.text).join(' ');
  const confidence = lines.length
    ? lines.reduce((sum, line) => sum + line.confidence, 0) / lines.length
    : 0;

  return {
    regionKey,
    label: region.label,
    mode: region.mode,
    text,
    confidence,
    lines,
    alternatives: [],
    method: 'det-multiline',
    box: pixelBox,
    timings,
    totalMs: performance.now() - started,
  };
}

/**
 * ランクゾーン読み取り:
 * 1) det複数行読み取り → parseRankZone (det box↔text対応は lines に保持したまま使う)
 * 2) Master/LegendではMPトークンの読み取り成否に依存せず('527 MF','527','3,004 MF'等も)、
 *    det候補ボックス(selectMpCandidateBoxes: 純カウント行/tier行帯/非数字を除外。
 *    combined count+MP行"33x Master 3,004 MP"はMPトークンを含むため候補に含める)を
 *    数字+カンマwhitelistでアンサンブル再読み取り(readMpLine)。MPトークン行が
 *    読めていれば従来どおりそのボックスも候補に含まれる
 * 3) 再読み取りの受容は NFKC空白除去後に /^[0-9][0-9,]*$/ のテキストのみ。
 *    選択は selectMpPoint (範囲バイアス×confidence×候補順)。数字候補無しは
 *    決して捏造せず rankPointsFinal=null (+parseRankZone由来の mp-not-read 警告)
 * 4) zone-textパースと再読み取りを比較し rankPointsFinal を決定
 * 5) ゾーン行が1本も取れない(no-lines)、または行はあるがtierだけ取れない(no-tier,
 *    例: det ['33x Master','3,004 MP'] でLegend本体を取りこぼし)場合は
 *    旧単一行profile-rankへフォールバック。マージと値ごとの帰属(F4)は
 *    normalizer側で行われるため、ここでは結果とreasonを正直に添付するだけ
 */
async function readRankZone(engine, bitmap, imageSize) {
  const region = REGIONS['profile-rank-zone'];
  const started = performance.now();
  const zoneValue = await readMultiLineRegion(engine, bitmap, 'profile-rank-zone', region, imageSize);
  const lines = zoneValue.lines ?? [];

  const zoneParse = parseRankZone(lines.map((line) => line.text));
  const mpCandidates = [];
  if (zoneParse.rankPoints != null) {
    const mpSourceLine =
      lines.find((line) => RANK_ZONE_REGEXES.mp.test(cleanZoneLine(line.text))) ?? null;
    mpCandidates.push({
      source: 'zone-text',
      text: zoneParse.subLine ?? zoneParse.tierLine ?? '',
      confidence: mpSourceLine?.confidence ?? zoneValue.confidence ?? 0,
      value: zoneParse.rankPoints,
    });
  }

  const cropAndRec = async (box, whitelist, recOptions = {}) => {
    const clamped = clampPixelBox(box, imageSize.width, imageSize.height);
    const decoded = await decodeCrop(engine, bitmap, clamped, whitelist, recOptions);
    zoneValue.timings.recMs += decoded.ms;
    return { text: decoded.text, confidence: decoded.confidence };
  };

  // B: MP数値再読み取りはMPトークンの成功に非依存(Master/Legendで常時試行)。
  // 候補選択・受容判定・選択式はすべてrank-zone.jsの純粋関数へ委譲する。
  const mpLine = lines.find((line) => RANK_ZONE_REGEXES.mp.test(cleanZoneLine(line.text))) ?? null;
  let mpReRead = null;
  if (mpLine || MP_POINT_TIERS.includes(zoneParse.tier)) {
    // det phaseのbox↔text対応を保ったままtier行ボックスを特定する
    const tierLineEntry = zoneParse.tierLine
      ? lines.find((line) => cleanZoneLine(line.text) === zoneParse.tierLine) ?? null
      : null;
    const candidateBoxes = selectMpCandidateBoxes(
      lines,
      tierLineEntry?.box ?? null,
      { zoneBox: zoneValue.box }
    );
    for (const candidateBox of candidateBoxes) {
      const attempts = [
        ['standard', padPixelBox(candidateBox, imageSize.width, imageSize.height, DEFAULT_PAD), {}],
        ['tight', padPixelBox(candidateBox, imageSize.width, imageSize.height, TIGHT_PAD), {}],
        ['wide', padPixelBox(candidateBox, imageSize.width, imageSize.height, WIDE_PAD), {}],
        ['contrast', padPixelBox(candidateBox, imageSize.width, imageSize.height, DEFAULT_PAD), { contrastBoost: true }],
      ];
      for (const [source, box, opts] of attempts) {
        const reRead = await readMpLine(box, { cropAndRec, recOptions: opts });
        mpCandidates.push({
          source: `mp-reread:${source}`,
          text: reRead.text,
          confidence: reRead.confidence,
          value: reRead.value,
        });
      }
    }
    // 受容: 数字/カンマのみのテキスト(先頭数字必須)かつ整数化できるものだけ。
    // 選択は範囲バイアス×confidence×候補順。1件も無ければnull(捏造しない)
    const acceptedRereads = mpCandidates.filter(
      (candidate) =>
        candidate.source.startsWith('mp-reread') &&
        isValidMpDigitsText(candidate.text) &&
        Number.isFinite(candidate.value)
    );
    mpReRead = selectMpPoint(acceptedRereads, { tier: zoneParse.tier });
  }

  // ホワイトリスト再読み取りが受容された場合はそれを優先し、
  // 無ければzone-textパースなどの残候補からconfidence最大を採る
  const finalPick =
    mpReRead ?? pickMpPoint(mpCandidates.filter((candidate) => !candidate.source.startsWith('mp-reread')));
  zoneValue.zoneParse = zoneParse;
  zoneValue.mpReRead = mpReRead;
  zoneValue.rankPointsFinal = finalPick?.value ?? null;
  zoneValue.rankPointsSource = finalPick?.source ?? null;
  zoneValue.rankPointsCandidates = mpCandidates;

  if (lines.length < 1 || zoneParse.tier == null) {
    // no-lines: ゾーンdetが不調 / no-tier: 行はあるがtierを取得できず。
    // 旧単一行profile-rankを読み、normalizerがtier/class/pointsをソース別にマージする
    const legacyFallbackReason = lines.length < 1 ? 'no-lines' : 'no-tier';
    const legacy = await readRegion(engine, bitmap, 'profile-rank', REGIONS['profile-rank'], imageSize);
    zoneValue.legacyFallback = { ...legacy, reason: legacyFallbackReason };
    zoneValue.legacyFallbackReason = legacyFallbackReason;
  }

  zoneValue.totalMs = performance.now() - started; // 全試行(legacy含む)を累積
  return zoneValue;
}

/** MPポイント候補: 値があるものの中で最高confidence。無ければ最高confidenceの生テキスト(value=null) */
function pickMpPoint(candidates) {
  if (!candidates.length) return null;
  const valid = candidates.filter((candidate) => Number.isFinite(candidate.value));
  const pool = valid.length ? valid : candidates;
  return pool.reduce((a, b) => (b.confidence > a.confidence ? b : a));
}

/** リージョンキーのサフィックスをcamelCaseへ(summary-win-rate → winRate) */
function toCamel(suffix) {
  return suffix.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

/** リージョンキー → 結果オブジェクト内の位置 */
function placeResult(result, regionKey, value) {
  if (regionKey.startsWith('anchor-')) {
    result.anchors.push(value);
    return;
  }
  const seasonMatch = /^season-(\d+)-(.+)$/.exec(regionKey);
  if (seasonMatch) {
    const slot = Number(seasonMatch[1]);
    result.seasonPokemon[slot - 1] = result.seasonPokemon[slot - 1] ?? { slot };
    result.seasonPokemon[slot - 1][toCamel(seasonMatch[2])] = value;
    return;
  }
  const historyMatch = /^history-(\d+)-(.+)$/.exec(regionKey);
  if (historyMatch) {
    const slot = Number(historyMatch[1]);
    result.matchHistory[slot - 1] = result.matchHistory[slot - 1] ?? { slot };
    result.matchHistory[slot - 1][toCamel(historyMatch[2])] = value;
    return;
  }
  if (regionKey.startsWith('summary-')) {
    result.summary[toCamel(regionKey.slice('summary-'.length))] = value;
    return;
  }
  if (regionKey.startsWith('profile-')) {
    result.profile[toCamel(regionKey.slice('profile-'.length))] = value;
  }
}

/** ピクセルボックス → 相対ボックス(toPixelBoxで丸めれば元に戻る精度) */
function pixelToRel(pixelBox, imageSize, scope = null) {
  const profileRelative = profilePixelBoxToRel(pixelBox, imageSize.layout, scope);
  if (profileRelative) return profileRelative;
  return {
    x: pixelBox.x / imageSize.width,
    y: pixelBox.y / imageSize.height,
    width: pixelBox.width / imageSize.width,
    height: pixelBox.height / imageSize.height,
  };
}

/**
 * Match Historyゾーンへdetを1回実行して行を動的に復元する。
 * クラスタ後すぐ plausibleRows で断片スラブ・非フル行を棄却し(F1)、
 * 品質上位 selection に壊れた行が混入しないようにする。
 * @returns {{ picked: Array<{row:Object, quality:number}>, candidateRows: number,
 *             plausibleCount: number, zoneBox: Object, detMs: number }}
 */
async function detectHistoryRows(engine, bitmap, imageSize) {
  const zoneBox = toProfilePixelBox(HISTORY_ZONE_REL, imageSize.width, imageSize.height, imageSize.layout, 'history');
  const timings = { recMs: 0, detMs: 0 };
  const sourceBoxes = await detBoxesForCrop(engine, bitmap, zoneBox, timings);
  const clustered = clusterIntoRows(sourceBoxes);
  // F1: 行高ピッチ検証 + フル行エビデンス(右端80%・左端カラムボックス)で
  // 妥当な行だけを品質選択へ進める。棄却された行は決してROI化しない。
  const zoneRef = { x: zoneBox.x, width: zoneBox.width };
  const plausible = plausibleRows(clustered, zoneRef);
  const picked = plausible
    .map((row) => ({ row, quality: rowQuality(row, zoneRef) }))
    .filter((entry) => entry.quality >= MIN_ROW_QUALITY)
    .sort((a, b) => b.quality - a.quality)
    .slice(0, MAX_HISTORY_ROWS)
    .sort((a, b) => a.row.top - b.row.top);
  return {
    picked,
    candidateRows: clustered.length,
    plausibleCount: plausible.length,
    zoneBox,
    detMs: timings.detMs,
  };
}

/**
 * OCRを実行する。
 * @param {File|Blob} file スクリーンショット
 * @param {Object} engine 初期化済みOcrEngine
 * @param {Object} [options]
 * @param {(progress: {stage: string, message?: string, done?: number, total?: number}) => void} [options.onProgress]
 * @returns {Promise<{ ocrResult: Object, normalized: Object, screenSupported: boolean, anchorScore: Object }>}
 */
export async function runOcrPipeline(file, engine, { onProgress = () => {} } = {}) {
  const pipelineStart = performance.now();
  const progress = (stage, message, extra = {}) => onProgress({ stage, message, ...extra });

  progress('image', '画像を読み込んでいます...');
  const bitmap = await createImageBitmap(file);
  // 例外経路を含めて必ずリソースを解放する(ImageBitmapと作業canvasは
  // パイプライン外へ参照を持ち出さない設計)
  try {
    return await runOcrPipelineInner(bitmap, engine, { onProgress: progress, pipelineStart });
  } finally {
    bitmap.close();
    releaseWorkCanvas();
  }
}

async function runOcrPipelineInner(bitmap, engine, { onProgress: progress, pipelineStart }) {
  const imageSize = {
    width: bitmap.width,
    height: bitmap.height,
    layout: detectProfileLayout(bitmap),
  };
  const timings = {
    imageMs: performance.now() - pipelineStart,
    screenMs: 0,
    profileMs: 0,
    summaryMs: 0,
    seasonMs: 0,
    historyMs: 0,
  };

  const ocrResult = {
    meta: {
      imageSize: { width: imageSize.width, height: imageSize.height },
      profileLayout: imageSize.layout,
      backends: { det: engine.backends.det, rec: engine.backends.rec },
      backendLabel: engine.backendLabel,
      modelLoadMs: engine.loadMs,
      startedAt: new Date().toISOString(),
    },
    anchors: [],
    profile: {},
    summary: {},
    seasonPokemon: [],
    matchHistory: [],
  };

  // ---- Screen Detection ----
  progress('screen', '対応しているプロフィール画面か判定しています...');
  const screenStart = performance.now();
  const anchorKeys = REGION_GROUPS.find((g) => g.id === 'anchors').keys;
  for (const key of anchorKeys) {
    const region = REGIONS[key];
    const value = await readRegion(engine, bitmap, key, region, imageSize);
    placeResult(ocrResult, key, value);
  }
  const anchorScore = scoreScreenAnchors(ocrResult.anchors);
  const screenSupported = isSupportedScreen(anchorScore);
  timings.screenMs = performance.now() - screenStart;
  ocrResult.meta.screen = { ...anchorScore, supported: screenSupported };

  if (!screenSupported) {
    progress('error', '対応しているプロフィール画面を検出できません');
    return {
      ocrResult,
      normalized: null,
      screenSupported: false,
      anchorScore,
    };
  }

  // ---- Field OCR (group単位で進捗報告) ----
  const groupTimings = { profile: 'profileMs', summary: 'summaryMs', season: 'seasonMs', history: 'historyMs' };
  for (const group of REGION_GROUPS.filter((g) => g.id !== 'anchors')) {
    progress(group.id, `${group.title}を読み取っています...`, { done: 0, total: group.keys.length });
    const groupStart = performance.now();
    let done = 0;

    if (group.id === 'history') {
      // ---- Match History: 動的行検出 → 失敗時は固定Yフォールバック ----
      const readFixedRows = async () => {
        const fixedTotal = group.keys.length;
        for (const key of group.keys) {
          const region = REGIONS[key];
          const value = region.multiLine
            ? await readMultiLineRegion(engine, bitmap, key, region, imageSize)
            : await readRegion(engine, bitmap, key, region, imageSize);
          placeResult(ocrResult, key, value);
          done += 1;
          progress(group.id, `${group.title}を読み取っています...`, { done, total: fixedTotal });
        }
        // H-pipe: 固定フォールバック経路でも動的経路と同一基準(行内セル
        // confidenceの平均)でrowConfidenceを算出する。下流の永続化ゲートは
        // rowConfidenceの存在が前提のため、未設定だと固定経路の行が全件漏れる
        for (const rowRecord of ocrResult.matchHistory) {
          if (!rowRecord) continue;
          const confidences = Object.values(rowRecord)
            .map((cell) => (cell && typeof cell === 'object' ? Number(cell.confidence) : NaN))
            .filter((cellConfidence) => Number.isFinite(cellConfidence));
          rowRecord.rowConfidence = confidences.length
            ? confidences.reduce((sum, cellConfidence) => sum + cellConfidence, 0) / confidences.length
            : 0;
        }
        ocrResult.meta.historyMethod = 'fixed-fallback';
        ocrResult.meta.historyRowCount = ocrResult.matchHistory.filter(Boolean).length;
      };

      const dynamic = await detectHistoryRows(engine, bitmap, imageSize);
      // F1監査: クラスタ数とplausibility通過数をmetaへ残す
      ocrResult.meta.historyCandidateRows = dynamic.candidateRows;
      ocrResult.meta.historyPlausibleRows = dynamic.plausibleCount;
      let dynamicAccepted = false;
      if (dynamic.picked.length >= MIN_DYNAMIC_HISTORY_ROWS) {
        const columnCount = Object.keys(deriveRowRoi(dynamic.picked[0].row, dynamic.zoneBox)).length;
        const total = dynamic.picked.length * columnCount;
        let slot = 0;
        for (const { row } of dynamic.picked) {
          slot += 1;
          const roi = deriveRowRoi(row, dynamic.zoneBox);
          const confidences = [];
          for (const [field, cell] of Object.entries(roi)) {
            const key = `history-${slot}-${field}`;
            const region = {
              box: pixelToRel(cell.box, imageSize, 'history'),
              mode: cell.mode,
              label: cell.label ?? field,
              multiLine: Boolean(cell.multiLine),
              ...(cell.altBox ? { altBox: pixelToRel(cell.altBox, imageSize, 'history') } : {}),
              ...(cell.pad ? { pad: cell.pad } : {}),
              ...(cell.optional ? { optional: true } : {}),
            };
            const value = region.multiLine
              ? await readMultiLineRegion(engine, bitmap, key, region, imageSize)
              : await readRegion(engine, bitmap, key, region, imageSize);
            confidences.push(value.confidence);
            placeResult(ocrResult, key, value);
            done += 1;
            progress(group.id, `${group.title}を読み取っています...`, { done, total });
          }
          const rowRecord = ocrResult.matchHistory[slot - 1];
          if (rowRecord) {
            rowRecord.rowConfidence = confidences.length
              ? confidences.reduce((sum, c) => sum + c, 0) / confidences.length
              : 0;
          }
        }
        // 投稿検証: 相対時刻アンカー(time列)が半数以上妥当なときだけ動的結果を採用する。
        // 断片化した行で「それっぽく」通過した場合の誤ROI抑止(速度より精度優先)。
        const RELATIVE_TIME_PATTERN = /(?:second|minute|hour|day|week|month|year)s?\s*ago|just now|たった今/i;
        const timeTexts = ocrResult.matchHistory
          .map((entry) => entry?.time?.text)
          .filter((t) => typeof t === 'string' && t.trim() !== '');
        const timeOkRatio = timeTexts.length
          ? timeTexts.filter((t) => RELATIVE_TIME_PATTERN.test(t.replace(/\s+/g, ' '))).length / timeTexts.length
          : 0;
        if (timeTexts.length > 0 && timeOkRatio >= 0.5) {
          dynamicAccepted = true;
          ocrResult.meta.historyMethod = 'dynamic';
          ocrResult.meta.historyRowCount = slot;
          ocrResult.meta.historyDetMs = dynamic.detMs;
        } else {
          ocrResult.matchHistory = [];
        }
      }
      if (!dynamicAccepted) {
        await readFixedRows();
        ocrResult.meta.historyFallbackReason = dynamic.picked.length >= MIN_DYNAMIC_HISTORY_ROWS
          ? 'postcheck'
          : 'insufficient-rows';
      }
      timings[groupTimings[group.id]] = performance.now() - groupStart;
      continue;
    }

    const total = group.keys.length;
    for (const key of group.keys) {
      const region = REGIONS[key];
      let value;
      if (key === 'profile-rank-zone') {
        value = await readRankZone(engine, bitmap, imageSize);
        // ゾーンdetが空だった場合の旧単一行フォールバック結果も配置
        if (value.legacyFallback) {
          placeResult(ocrResult, 'profile-rank', value.legacyFallback);
        }
      } else if (ENSEMBLE_FIELDS.has(key)) {
        value = await readRegionEnsemble(engine, bitmap, key, region, imageSize);
      } else {
        value = region.multiLine
          ? await readMultiLineRegion(engine, bitmap, key, region, imageSize)
          : await readRegion(engine, bitmap, key, region, imageSize);
      }
      placeResult(ocrResult, key, value);
      done += 1;
      progress(group.id, `${group.title}を読み取っています...`, { done, total });
    }
    timings[groupTimings[group.id]] = performance.now() - groupStart;
  }

  // ---- Pokémon名の照合(OCR名 vs 正規リスト) ----
  for (const row of ocrResult.seasonPokemon) {
    if (row.name?.text) {
      const match = matchPokemonName(row.name.text);
      row.name.pokemonMatch = match;
    }
  }
  if (ocrResult.profile.favoritePokemon?.text) {
    ocrResult.profile.favoritePokemon.pokemonMatch = matchPokemonName(ocrResult.profile.favoritePokemon.text);
  }

  // ---- Normalize + Validation ----
  progress('validate', '結果を検証しています...');
  const normalized = normalizeOcrResult(ocrResult);

  ocrResult.meta.timings = timings;
  ocrResult.meta.totalMs = performance.now() - pipelineStart;
  ocrResult.meta.finishedAt = new Date().toISOString();
  progress('done', 'OCRが完了しました');

  return { ocrResult, normalized, screenSupported: true, anchorScore };
}
