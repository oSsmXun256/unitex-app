/** Browser-side reader for the fixed v1 match result screens. */

import { decodeCtc, buildAllowedMask } from '../ocr/ctc-decode.js';
import {
  canvasToRecInput,
  canvasToDetInput,
  cropRegion,
  releaseWorkCanvas,
  WHITELISTS,
} from '../ocr/preprocess.js';
import { clampPixelBox, padPixelBox } from '../ocr/regions.js';
import { extractBoxes, mapBoxesToSource } from '../ocr/det-postprocess.js';
import {
  detectScreenTypeFromCanvas,
  detectUniteApiModal,
  inferWinner,
  matchRegions,
  MATCH_SIDES,
  uniteApiRegions,
  UNITE_API_SCREEN_TYPE,
  toPixelBox,
} from './layout.js';

const MATCH_PAD = Object.freeze({ xRatio: 0.04, yRatio: 0.15, minPx: 2 });
let readerTail = Promise.resolve();

function progress(onProgress, message, done, total) {
  onProgress({ stage: 'match-ocr', message, done, total });
}

async function readRegion(engine, bitmap, imageSize, region) {
  const rawBox = toPixelBox(region.box, imageSize.width, imageSize.height);
  const box = padPixelBox(rawBox, imageSize.width, imageSize.height, MATCH_PAD);
  const variants = [{ box, source: 'standard', contrastBoost: false }];
  if (region.mode === 'name') {
    variants.push({
      box: padPixelBox(
        { ...rawBox, x: rawBox.x + 8, width: Math.max(1, rawBox.width - 8) },
        imageSize.width,
        imageSize.height,
        { xRatio: 0.01, yRatio: 0.1, minPx: 1 }
      ),
      source: 'name-tight',
      contrastBoost: false,
    });
    variants.push({ box, source: 'name-contrast', contrastBoost: true });
  } else if (region.label === 'level') {
    variants.push({ box, source: 'level-contrast', contrastBoost: true });
    // The level badge sits partly under the Pokémon icon.  Its first glyph is
    // easy for a fixed crop to clip by a few pixels, especially on the fourth
    // row where the card texture is darkest.  Keep the original observation
    // and add a wider candidate; selection is still based on the raw OCR
    // confidence and no numeric correction is applied.
    variants.push({
      box: padPixelBox(
        { x: rawBox.x - 12, y: rawBox.y - 4, width: rawBox.width + 22, height: rawBox.height + 8 },
        imageSize.width,
        imageSize.height,
        { xRatio: 0, yRatio: 0, minPx: 1 }
      ),
      source: 'level-wide',
      contrastBoost: false,
    });
    variants.push({
      box: padPixelBox(
        { x: rawBox.x - 12, y: rawBox.y - 4, width: rawBox.width + 22, height: rawBox.height + 8 },
        imageSize.width,
        imageSize.height,
        { xRatio: 0, yRatio: 0, minPx: 1 }
      ),
      source: 'level-wide-contrast',
      contrastBoost: true,
    });
  }
  if (region.uniteApi && region.mode === 'numeric') {
    const tightBox = padPixelBox(
      rawBox,
      imageSize.width,
      imageSize.height,
      { xRatio: 0.04, yRatio: 0, minPx: 0 }
    );
    variants.push({ box: tightBox, source: 'unite-api-tight', contrastBoost: false });
    variants.push({ box: tightBox, source: 'unite-api-tight-contrast', contrastBoost: true });
  }
  if (region.uniteApi && region.label === 'level') {
    const focusBox = padPixelBox(
      {
        x: rawBox.x - 5,
        y: rawBox.y + 7,
        width: rawBox.width,
        height: Math.max(1, rawBox.height - 6),
      },
      imageSize.width,
      imageSize.height,
      { xRatio: 0, yRatio: 0, minPx: 0 }
    );
    variants.push({ box: focusBox, source: 'unite-api-level-focus', contrastBoost: false });
    variants.push({ box: focusBox, source: 'unite-api-level-focus-contrast', contrastBoost: true });
    const digitY = rawBox.y + 7;
    const digitHeight = Math.max(1, rawBox.height - 6);
    const leftDigitBox = padPixelBox(
      { x: rawBox.x - 6, y: digitY, width: 15, height: digitHeight },
      imageSize.width,
      imageSize.height,
      { xRatio: 0, yRatio: 0, minPx: 0 }
    );
    const rightDigitBox = padPixelBox(
      { x: rawBox.x + 1, y: digitY, width: 15, height: digitHeight },
      imageSize.width,
      imageSize.height,
      { xRatio: 0, yRatio: 0, minPx: 0 }
    );
    variants.push({ box: leftDigitBox, source: 'unite-api-level-left-digit', contrastBoost: false });
    variants.push({ box: rightDigitBox, source: 'unite-api-level-right-digit', contrastBoost: false });
  }
  if (region.uniteApi && region.label === 'score') {
    const focusBox = padPixelBox(
      {
        x: rawBox.x + 18,
        y: rawBox.y + 8,
        width: Math.max(1, rawBox.width - 12),
        height: Math.max(1, rawBox.height - 12),
      },
      imageSize.width,
      imageSize.height,
      { xRatio: 0, yRatio: 0, minPx: 0 }
    );
    variants.push({ box: focusBox, source: 'unite-api-score-focus', contrastBoost: false });
    variants.push({ box: focusBox, source: 'unite-api-score-focus-contrast', contrastBoost: true });
  }
  const candidates = [];
  for (const variant of variants) {
    candidates.push(await readRegionOnce(engine, bitmap, variant.box, region, variant));
  }
  if (region.uniteApi && region.mode === 'numeric') {
    candidates.push(await readRegionOnce(engine, bitmap, box, region, {
      source: 'unite-api-contrast',
      contrastBoost: true,
    }));
  }
  if (region.mode === 'name') {
    const detBoxes = await detectNameBoxes(engine, bitmap, box, imageSize);
    for (const [index, detBox] of detBoxes.entries()) {
      candidates.push(await readRegionOnce(engine, bitmap, detBox, region, {
        source: index === 0 ? 'name-det' : `name-det-wide-${index}`,
        contrastBoost: false,
      }));
    }
  }
  const best = chooseCandidate(candidates, region);
  const { source, ...winner } = best;
  return {
    ...winner,
    method: source,
    candidates: candidates.map(({ source: candidateSource, ...candidate }) => ({ ...candidate, source: candidateSource })),
  };
}

function chooseCandidate(candidates, region) {
  const byConfidence = (items) => items.reduce((current, candidate) =>
    candidate.confidence > current.confidence ? candidate : current
  );
  if (region.uniteApi && region.label === 'score') {
    const integers = candidates.filter((candidate) => /^\d+$/.test(candidate.text));
    if (integers.length) {
      const standard = integers.find((candidate) => candidate.source === 'standard');
      return standard ?? byConfidence(integers);
    }
  }
  if (region.uniteApi && region.label === 'level') {
    const levels = candidates.filter((candidate) => {
      if (!/^\d{1,2}$/.test(candidate.text)) return false;
      const value = Number(candidate.text);
      return value >= 1 && value <= 20;
    });
    if (levels.length) {
      const best = byConfidence(levels);
      const twoDigitCandidates = levels.filter((candidate) => candidate.text.length === 2);
      const twoDigit = twoDigitCandidates.length ? byConfidence(twoDigitCandidates) : null;
      // The icon badge renders repeated levels such as "11" with no CTC
      // blank between the glyphs.  A two-digit candidate from the focused
      // badge crop is preferred when it is close to the one-digit candidate.
      if (/^\d$/.test(best.text) && twoDigit && twoDigit.confidence >= best.confidence - 0.05) {
        return twoDigit;
      }
      return best;
    }
  }
  return byConfidence(candidates);
}

async function detectNameBoxes(engine, bitmap, pixelBox, imageSize) {
  const crop = cropRegion(bitmap, pixelBox);
  const detInput = canvasToDetInput(crop);
  const det = await engine.runDet(detInput.data, detInput.width, detInput.height);
  const boxes = extractBoxes(det.probMap, det.height, det.width).map((box) =>
    mapBoxesToSource([box], {
      x: pixelBox.x,
      y: pixelBox.y,
      scaleX: detInput.scaleX,
      scaleY: detInput.scaleY,
    })[0]
  );
  if (!boxes.length) return [];
  const minX = Math.min(...boxes.map((item) => item.x));
  const minY = Math.min(...boxes.map((item) => item.y));
  const maxX = Math.max(...boxes.map((item) => item.x + item.width));
  const maxY = Math.max(...boxes.map((item) => item.y + item.height));
  const union = {
    x: Math.floor(minX),
    y: Math.floor(minY),
    width: Math.ceil(maxX - minX),
    height: Math.ceil(maxY - minY),
  };
  // DBNet can omit a low-contrast leading glyph.  A small, deterministic
  // left/right expansion gives the recognizer another raw observation while
  // preserving the unmodified fixed ROI as the primary candidate.
  return [
    clampPixelBox(union, imageSize.width, imageSize.height),
    clampPixelBox(
      { x: union.x - 12, y: union.y - 3, width: union.width + 24, height: union.height + 6 },
      imageSize.width,
      imageSize.height
    ),
    clampPixelBox(
      { x: union.x - 24, y: union.y - 3, width: union.width + 36, height: union.height + 6 },
      imageSize.width,
      imageSize.height
    ),
  ];
}

async function readRegionOnce(engine, bitmap, box, region, { source, contrastBoost }) {
  const crop = cropRegion(bitmap, box);
  const input = canvasToRecInput(crop, { contrastBoost });
  const result = await engine.runRec(input.data, input.width);
  // Copy the output immediately after inference.  No further crop or await is
  // allowed to occur while the shared work canvas/output is being consumed.
  const logits = result.logits instanceof Float32Array
    ? Float32Array.from(result.logits)
    : Float32Array.from(result.logits ?? []);
  const mask = buildAllowedMask(engine.labels, WHITELISTS[region.mode] ?? null);
  const decoded = decodeCtc(logits, result.frames, result.classes, engine.labels, mask);
  return {
    source,
    text: decoded.text.trim(),
    confidence: Number.isFinite(decoded.confidence) ? decoded.confidence : 0,
    alternatives: decoded.alternatives ?? [],
    box,
  };
}

function makeCanvas(bitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  return { canvas, ctx };
}

function valueOf(values, key) {
  return values[key]?.text ?? '';
}

function confidenceOf(values, key) {
  return values[key]?.confidence ?? 0;
}

function observationFromValues(screenType, values, imageSize) {
  const leftScore = valueOf(values, 'header:left-score');
  const rightScore = valueOf(values, 'header:right-score');
  const rows = [];
  for (const side of MATCH_SIDES) {
    for (let slot = 1; slot <= 5; slot += 1) {
      const key = `${side}-${slot}`;
      const row = {
        side,
        slot,
        name: valueOf(values, `${key}:name`),
        level: valueOf(values, `${key}:level`),
        confidence: {
          name: confidenceOf(values, `${key}:name`),
          level: confidenceOf(values, `${key}:level`),
        },
      };
      const fields = screenType === 'detail'
        ? ['score', 'kos', 'assists', 'performance']
        : ['damageDealt', 'damageDealtPct', 'damageTaken', 'damageTakenPct', 'healing', 'healingPct'];
      for (const field of fields) {
        row[field] = valueOf(values, `${key}:${field}`);
        row.confidence[field] = confidenceOf(values, `${key}:${field}`);
      }
      rows.push(row);
    }
  }
  const leftLabel = valueOf(values, 'header:left-result');
  const rightLabel = valueOf(values, 'header:right-result');
  return {
    screenType,
    winner: inferWinner({ leftLabel, rightLabel, leftScore, rightScore }),
    teamScores: { left: leftScore, right: rightScore },
    resultLabels: { left: leftLabel, right: rightLabel },
    players: rows,
    rawObservation: {
      screenType,
      imageSize,
      fields: Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, {
          text: value.text,
          confidence: value.confidence,
          alternatives: value.alternatives,
          candidates: value.candidates?.map((candidate) => ({
            source: candidate.source,
            text: candidate.text,
            confidence: candidate.confidence,
          })),
          box: value.box,
        }])
      ),
    },
  };
}

function observationFromUniteApiValues(values, imageSize, modalBox) {
  const leftScore = valueOf(values, 'header:left-score');
  const rightScore = valueOf(values, 'header:right-score');
  const leftLabel = valueOf(values, 'header:left-result');
  const rightLabel = valueOf(values, 'header:right-result');
  const rows = [];
  for (const side of MATCH_SIDES) {
    for (let slot = 1; slot <= 5; slot += 1) {
      const key = `${side}-${slot}`;
      const row = {
        side,
        slot,
        name: valueOf(values, `${key}:name`),
        level: valueOf(values, `${key}:level`),
        score: valueOf(values, `${key}:score`),
        kos: valueOf(values, `${key}:kos`),
        assists: valueOf(values, `${key}:assists`),
        performance: null,
        damageDealt: valueOf(values, `${key}:damageDealt`),
        damageDealtPct: null,
        damageTaken: valueOf(values, `${key}:damageTaken`),
        damageTakenPct: null,
        healing: valueOf(values, `${key}:healing`),
        healingPct: null,
        confidence: {},
      };
      for (const field of ['name', 'level', 'score', 'kos', 'assists', 'damageDealt', 'damageTaken', 'healing']) {
        row.confidence[field] = confidenceOf(values, `${key}:${field}`);
      }
      rows.push(row);
    }
  }
  return {
    screenType: UNITE_API_SCREEN_TYPE,
    winner: inferWinner({ leftLabel, rightLabel, leftScore, rightScore }),
    teamScores: { left: leftScore, right: rightScore },
    resultLabels: { left: leftLabel, right: rightLabel },
    players: rows,
    rawObservation: {
      screenType: UNITE_API_SCREEN_TYPE,
      imageSize,
      modalBox,
      fields: Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, {
          text: value.text,
          confidence: value.confidence,
          alternatives: value.alternatives,
          candidates: value.candidates?.map((candidate) => ({
            source: candidate.source,
            text: candidate.text,
            confidence: candidate.confidence,
          })),
          box: value.box,
        }])
      ),
    },
  };
}

async function readMatchImageInner(file, engine, { onProgress = () => {} } = {}) {
  let bitmap = null;
  let tabCanvas = null;
  try {
    bitmap = await createImageBitmap(file);
    const imageSize = { width: bitmap.width, height: bitmap.height };
    const tab = makeCanvas(bitmap);
    tabCanvas = tab.canvas;
    const uniteApi = detectUniteApiModal(tab.ctx, bitmap.width, bitmap.height);
    if (uniteApi) {
      const regions = uniteApiRegions(uniteApi.box, bitmap.width, bitmap.height);
      const keys = Object.keys(regions);
      const values = {};
      for (const [index, key] of keys.entries()) {
        progress(onProgress, `${UNITE_API_SCREEN_TYPE}: ${regions[key].label}を読み取り中`, index + 1, keys.length);
        // preprocess.js owns module-global canvases; consume/copy every OCR
        // result before starting the next crop.
        values[key] = await readRegion(engine, bitmap, { width: bitmap.width, height: bitmap.height }, regions[key]);
      }
      const observation = observationFromUniteApiValues(values, { width: bitmap.width, height: bitmap.height }, uniteApi.box);
      return {
        ...observation,
        screenType: UNITE_API_SCREEN_TYPE,
        tabScores: { uniteApi: uniteApi.score },
        modalBox: uniteApi.box,
        fileName: file.name ?? null,
        fileSize: file.size ?? null,
        imageSize: { width: bitmap.width, height: bitmap.height },
      };
    }
    const detected = detectScreenTypeFromCanvas(tab.ctx, bitmap.width, bitmap.height);
    if (!detected.screenType) {
      throw new Error('Detail/Battle Dataのactive tabを判定できません。対応画面を確認してください');
    }
    const regions = matchRegions(detected.screenType);
    const keys = Object.keys(regions);
    const values = {};
    for (const [index, key] of keys.entries()) {
      progress(onProgress, `${detected.screenType}: ${regions[key].label}を読み取り中`, index + 1, keys.length);
      // This loop is intentionally sequential: preprocess.js owns module-global
      // canvases and the next crop must not start until the prior result is
      // decoded/copied out.
      values[key] = await readRegion(engine, bitmap, imageSize, regions[key]);
    }
    const observation = observationFromValues(detected.screenType, values, imageSize);
    return {
      ...observation,
      screenType: detected.screenType,
      tabScores: detected.scores,
      fileName: file.name ?? null,
      fileSize: file.size ?? null,
      imageSize,
    };
  } finally {
    if (bitmap) bitmap.close();
    if (tabCanvas) {
      tabCanvas.width = 0;
      tabCanvas.height = 0;
    }
    releaseWorkCanvas();
  }
}

/** Queue readers so separate callers cannot overlap shared-canvas work. */
export function readMatchImage(file, engine, options = {}) {
  const run = readerTail.then(() => readMatchImageInner(file, engine, options));
  readerTail = run.catch(() => undefined);
  return run;
}

export { observationFromValues, observationFromUniteApiValues, readMatchImageInner };
