/**
 * Fixed layout for the Pokémon UNITE post-match screens used by match OCR v1.
 *
 * The supplied result screens are a fixed 2622x1206 layout.  Coordinates are
 * kept normalized so the same reader works for browser screenshots rendered at
 * a different pixel density.  This module is DOM-free so merge/layout rules
 * can be regression-tested without a browser.
 */

export const MATCH_REFERENCE_SIZE = Object.freeze({ width: 2622, height: 1206 });
export const MATCH_SCREEN_TYPES = Object.freeze(['detail', 'battle-data']);
export const UNITE_API_SCREEN_TYPE = 'unite-api';
export const MATCH_SIDES = Object.freeze(['left', 'right']);

export const UNITE_API_REFERENCE_SIZE = Object.freeze({ width: 998, height: 634 });

const ROW_TOPS = Object.freeze([292, 427, 562, 697, 832]);
const TAB_BOXES = Object.freeze({
  detail: Object.freeze({ x: 1320, y: 43, width: 360, height: 72 }),
  'battle-data': Object.freeze({ x: 1680, y: 43, width: 370, height: 72 }),
});

// The two team cards have the same columns.  The right card is offset by the
// center gutter; keeping explicit values makes the OCR boxes easy to audit
// against the source screenshot.
const SIDE_COLUMNS = Object.freeze({
  left: Object.freeze({
    name: 366,
    level: 325,
    detail: Object.freeze({ score: 742, kos: 875, assists: 985, performance: 1170 }),
    battle: Object.freeze({
      damageDealt: 742,
      damageDealtPct: 742,
      damageTaken: 895,
      damageTakenPct: 895,
      healing: 1057,
      healingPct: 1057,
    }),
  }),
  right: Object.freeze({
    name: 1475,
    level: 1435,
    detail: Object.freeze({ score: 1850, kos: 1985, assists: 2095, performance: 2270 }),
    battle: Object.freeze({
      damageDealt: 1850,
      damageDealtPct: 1850,
      damageTaken: 2003,
      damageTakenPct: 2003,
      healing: 2165,
      healingPct: 2165,
    }),
  }),
});

function rel(x, y, width, height) {
  return Object.freeze({
    x: x / MATCH_REFERENCE_SIZE.width,
    y: y / MATCH_REFERENCE_SIZE.height,
    width: width / MATCH_REFERENCE_SIZE.width,
    height: height / MATCH_REFERENCE_SIZE.height,
  });
}

function fieldBox(x, y, width, height, mode, label) {
  return Object.freeze({ box: rel(x, y, width, height), mode, label });
}

function rowRegions(side, slot, screenType) {
  const top = ROW_TOPS[slot - 1];
  const columns = SIDE_COLUMNS[side];
  const key = `${side}-${slot}`;
  const common = {
    name: fieldBox(columns.name, top + 28, 292, 40, 'name', 'player name'),
    level: fieldBox(columns.level, top + 70, 48, 34, 'numeric', 'level'),
  };
  const stats = screenType === 'detail'
    ? {
        score: fieldBox(columns.detail.score, top + 22, 118, 42, 'numeric', 'score'),
        kos: fieldBox(columns.detail.kos, top + 22, 88, 42, 'numeric', 'kos'),
        assists: fieldBox(columns.detail.assists, top + 22, 92, 42, 'numeric', 'assists'),
        performance: fieldBox(columns.detail.performance, top + 18, 103, 48, 'numeric', 'performance'),
      }
    : {
        damageDealt: fieldBox(columns.battle.damageDealt, top + 20, 133, 42, 'numeric', 'damage dealt'),
        damageDealtPct: fieldBox(columns.battle.damageDealtPct + 12, top + 62, 115, 30, 'numeric', 'damage dealt %'),
        damageTaken: fieldBox(columns.battle.damageTaken, top + 20, 133, 42, 'numeric', 'damage taken'),
        damageTakenPct: fieldBox(columns.battle.damageTakenPct + 12, top + 62, 115, 30, 'numeric', 'damage taken %'),
        healing: fieldBox(columns.battle.healing, top + 20, 133, 42, 'numeric', 'healing'),
        healingPct: fieldBox(columns.battle.healingPct + 12, top + 62, 115, 30, 'numeric', 'healing %'),
      };
  return Object.fromEntries(
    Object.entries({
      [`${key}:name`]: common.name,
      [`${key}:level`]: common.level,
      ...Object.fromEntries(Object.entries(stats).map(([field, value]) => [`${key}:${field}`, value])),
    })
  );
}

export function matchRegions(screenType) {
  if (!MATCH_SCREEN_TYPES.includes(screenType)) return {};
  const regions = {
    'header:left-score': fieldBox(1182, 166, 105, 48, 'numeric', 'left team score'),
    'header:right-score': fieldBox(1338, 166, 105, 48, 'numeric', 'right team score'),
    'header:left-result': fieldBox(176, 166, 145, 48, 'text', 'left result'),
    'header:right-result': fieldBox(2290, 166, 165, 48, 'text', 'right result'),
  };
  for (const side of MATCH_SIDES) {
    for (let slot = 1; slot <= 5; slot += 1) {
      Object.assign(regions, rowRegions(side, slot, screenType));
    }
  }
  return Object.freeze(regions);
}

export function toPixelBox(box, imageWidth, imageHeight) {
  return {
    x: Math.round(box.x * imageWidth),
    y: Math.round(box.y * imageHeight),
    width: Math.max(1, Math.round(box.width * imageWidth)),
    height: Math.max(1, Math.round(box.height * imageHeight)),
  };
}

export function tabScoreFromPixels(imageData) {
  const data = imageData?.data ?? [];
  let active = 0;
  let total = 0;
  for (let index = 0; index + 3 < data.length; index += 4) {
    const red = data[index];
    const green = data[index + 1];
    const blue = data[index + 2];
    // The active tab is the warm yellow/orange pill; inactive tabs are dark
    // navy.  This intentionally uses a broad color test, not a hard pixel.
    if (red > 150 && green > 105 && red > blue * 1.35 && green > blue * 1.05) active += 1;
    total += 1;
  }
  return total ? active / total : 0;
}

export function classifyActiveTab({ detail = 0, battleData = 0, 'battle-data': battle = battleData } = {}) {
  const detailScore = Number(detail);
  const battleScore = Number(battle);
  if (!Number.isFinite(detailScore) || !Number.isFinite(battleScore)) return null;
  if (Math.max(detailScore, battleScore) < 0.12 || Math.abs(detailScore - battleScore) < 0.08) return null;
  return detailScore > battleScore ? 'detail' : 'battle-data';
}

/** Detect the selected Detail/Battle Data tab from a screenshot canvas. */
export function detectScreenTypeFromCanvas(ctx, imageWidth, imageHeight) {
  if (!ctx || !imageWidth || !imageHeight) return null;
  const scoreFor = (type) => {
    // TAB_BOXES is stored in reference pixels; convert explicitly to the
    // actual screenshot size.
    const x = Math.round((TAB_BOXES[type].x / MATCH_REFERENCE_SIZE.width) * imageWidth);
    const y = Math.round((TAB_BOXES[type].y / MATCH_REFERENCE_SIZE.height) * imageHeight);
    const width = Math.max(1, Math.round((TAB_BOXES[type].width / MATCH_REFERENCE_SIZE.width) * imageWidth));
    const height = Math.max(1, Math.round((TAB_BOXES[type].height / MATCH_REFERENCE_SIZE.height) * imageHeight));
    const insetX = Math.round(width * 0.18);
    const insetY = Math.round(height * 0.18);
    return tabScoreFromPixels(ctx.getImageData(x + insetX, y + insetY, Math.max(1, width - insetX * 2), Math.max(1, height - insetY * 2)));
  };
  const detail = scoreFor('detail');
  const battleData = scoreFor('battle-data');
  return { screenType: classifyActiveTab({ detail, battleData }), scores: { detail, battleData } };
}

function isUniteApiPanelPixel(data, index) {
  const red = data[index];
  const green = data[index + 1];
  const blue = data[index + 2];
  return red >= 24 && red <= 55 && green >= 30 && green <= 65 && blue >= 40 && blue <= 85 && blue > red * 1.2;
}

function longestPanelRun(imageData, y, minX, maxX) {
  const { data, width } = imageData;
  let bestStart = 0;
  let bestEnd = 0;
  let start = null;
  for (let x = minX; x < maxX; x += 1) {
    if (isUniteApiPanelPixel(data, (y * width + x) * 4)) {
      if (start === null) start = x;
    } else if (start !== null) {
      if (x - start > bestEnd - bestStart) {
        bestStart = start;
        bestEnd = x;
      }
      start = null;
    }
  }
  if (start !== null && maxX - start > bestEnd - bestStart) {
    bestStart = start;
    bestEnd = maxX;
  }
  return { x: bestStart, width: bestEnd - bestStart };
}

function panelFillRatio(imageData) {
  const { data, width, height } = imageData;
  const sampleX = Math.max(1, Math.floor(width / 20));
  const sampleY = Math.max(1, Math.floor(height / 16));
  let matched = 0;
  let total = 0;
  for (let y = sampleY; y < height; y += sampleY) {
    for (let x = sampleX; x < width; x += sampleX) {
      total += 1;
      if (isUniteApiPanelPixel(data, (y * width + x) * 4)) matched += 1;
    }
  }
  return total ? matched / total : 0;
}

/**
 * Locate the UniteAPI Match Details modal and return its pixel box.  A modal
 * crop is accepted as-is; a full-page capture is located from its centered
 * blue-gray panel runs.  This intentionally identifies the container before
 * applying any row coordinates so both input forms share one normalized ROI.
 */
export function detectUniteApiModal(ctx, imageWidth, imageHeight) {
  if (!ctx || !Number.isInteger(imageWidth) || !Number.isInteger(imageHeight) || imageWidth < 1 || imageHeight < 1) {
    return null;
  }
  const ratio = imageWidth / imageHeight;
  const modalLikeRatio = ratio >= 1.3 && ratio <= 1.9;
  const imageData = ctx.getImageData(0, 0, imageWidth, imageHeight);
  if (modalLikeRatio && imageWidth >= 700 && imageHeight >= 400 && panelFillRatio(imageData) >= 0.22) {
    return {
      screenType: UNITE_API_SCREEN_TYPE,
      box: { x: 0, y: 0, width: imageWidth, height: imageHeight },
      score: panelFillRatio(imageData),
      cropped: true,
    };
  }

  const minWidth = Math.max(700, Math.floor(imageWidth * 0.38));
  const maxWidth = Math.floor(imageWidth * 0.8);
  const maxSearchY = Math.min(imageHeight - 1, Math.floor(imageHeight * 0.78));
  const rows = [];
  for (let y = 0; y <= maxSearchY; y += 1) {
    const run = longestPanelRun(imageData, y, 0, imageWidth);
    const center = run.x + run.width / 2;
    if (
      run.width >= minWidth &&
      run.width <= maxWidth &&
      center >= imageWidth * 0.3 &&
      center <= imageWidth * 0.7
    ) {
      rows.push({ y, ...run });
    }
  }
  if (!rows.length) return null;

  const groups = [];
  let group = null;
  for (const row of rows) {
    // Text and card separators interrupt the panel-color run for several
    // dozen pixels; keep those gaps inside one modal candidate while still
    // separating the page content below it.
    if (!group || row.y - group.lastY > 48) {
      group = { firstY: row.y, lastY: row.y, rows: [row] };
      groups.push(group);
    } else {
      group.lastY = row.y;
      group.rows.push(row);
    }
  }
  const candidate = groups
    .filter((item) => item.lastY - item.firstY >= 400)
    .sort((a, b) => (b.lastY - b.firstY) - (a.lastY - a.firstY))[0];
  if (!candidate) return null;
  const x = Math.max(0, Math.min(...candidate.rows.map((row) => row.x)) - 2);
  const right = Math.min(imageWidth, Math.max(...candidate.rows.map((row) => row.x + row.width)) + 2);
  const y = Math.max(0, candidate.firstY - 2);
  const bottom = Math.min(imageHeight, candidate.lastY + 3);
  const box = { x, y, width: right - x, height: bottom - y };
  const boxRatio = box.width / box.height;
  if (box.width < 700 || box.height < 400 || boxRatio < 1.3 || boxRatio > 1.9) return null;
  return {
    screenType: UNITE_API_SCREEN_TYPE,
    box,
    score: Math.min(1, (candidate.lastY - candidate.firstY) / box.height),
    cropped: false,
  };
}

function uniteApiField(modalBox, imageWidth, imageHeight, x, y, width, height, mode, label) {
  return {
    box: {
      x: (modalBox.x + (x / UNITE_API_REFERENCE_SIZE.width) * modalBox.width) / imageWidth,
      y: (modalBox.y + (y / UNITE_API_REFERENCE_SIZE.height) * modalBox.height) / imageHeight,
      width: (width / UNITE_API_REFERENCE_SIZE.width) * modalBox.width / imageWidth,
      height: (height / UNITE_API_REFERENCE_SIZE.height) * modalBox.height / imageHeight,
    },
    mode,
    label,
    uniteApi: true,
  };
}

/** Return normalized ROIs for one UniteAPI Match Details modal. */
export function uniteApiRegions(modalBox, imageWidth, imageHeight) {
  if (!modalBox || !imageWidth || !imageHeight) return {};
  const regions = {
    'header:left-score': uniteApiField(modalBox, imageWidth, imageHeight, 100, 78, 58, 30, 'numeric', 'left team score'),
    'header:right-score': uniteApiField(modalBox, imageWidth, imageHeight, 100, 356, 72, 30, 'numeric', 'right team score'),
    'header:left-result': uniteApiField(modalBox, imageWidth, imageHeight, 135, 66, 300, 42, 'text', 'left result'),
    'header:right-result': uniteApiField(modalBox, imageWidth, imageHeight, 135, 344, 270, 42, 'text', 'right result'),
  };
  const rows = [
    { side: 'left', top: 145 },
    { side: 'right', top: 424 },
  ];
  for (const { side, top } of rows) {
    for (let slot = 1; slot <= 5; slot += 1) {
      const rowTop = top + (slot - 1) * 40;
      const key = `${side}-${slot}`;
      const fields = {
        // Keep the name ROI left of the Skills column.  The previous 230px
        // width reached into the first skill icon and let DBNet treat it as
        // part of a player name on compact screenshots.
        name: uniteApiField(modalBox, imageWidth, imageHeight, 135, rowTop, 155, 31, 'name', 'player name'),
        level: uniteApiField(modalBox, imageWidth, imageHeight, 42, rowTop + 15, 34, 21, 'numeric', 'level'),
        kos: uniteApiField(modalBox, imageWidth, imageHeight, 482, rowTop + 1, 38, 29, 'numeric', 'kos'),
        assists: uniteApiField(modalBox, imageWidth, imageHeight, 552, rowTop + 1, 42, 29, 'numeric', 'assists'),
        damageDealt: uniteApiField(modalBox, imageWidth, imageHeight, 630, rowTop + 1, 90, 29, 'numeric', 'damage dealt'),
        damageTaken: uniteApiField(modalBox, imageWidth, imageHeight, 744, rowTop + 1, 90, 29, 'numeric', 'damage taken'),
        healing: uniteApiField(modalBox, imageWidth, imageHeight, 856, rowTop + 1, 78, 29, 'numeric', 'healing'),
        score: uniteApiField(modalBox, imageWidth, imageHeight, 936, rowTop + 1, 56, 29, 'numeric', 'score'),
      };
      for (const [field, region] of Object.entries(fields)) regions[`${key}:${field}`] = region;
    }
  }
  return Object.freeze(regions);
}

function textValue(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[‐‑‒–—−]/g, '-').replace(/\s+/g, ' ').trim();
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value) !== '';
}

function firstValue(...values) {
  return values.find(hasValue) ?? '';
}

function normalizedLabel(value) {
  return textValue(value).toUpperCase().replace(/\s+/g, '');
}

export function inferWinner({ leftLabel = '', rightLabel = '', leftScore = '', rightScore = '' } = {}) {
  const left = normalizedLabel(leftLabel);
  const right = normalizedLabel(rightLabel);
  const leftWin = left.includes('WIN') || left.includes('VICTORY') || left.includes('勝');
  const rightWin = right.includes('WIN') || right.includes('VICTORY') || right.includes('勝');
  const leftLoss = left.includes('LOSS') || left.includes('LOSE') || left.includes('DEFEAT') || left.includes('SURRENDER');
  const rightLoss = right.includes('LOSS') || right.includes('LOSE') || right.includes('DEFEAT') || right.includes('SURRENDER');
  if (leftWin && rightLoss) return 'left';
  if (rightWin && leftLoss) return 'right';
  if (leftWin !== rightWin) return leftWin ? 'left' : 'right';
  const leftNumber = Number(String(leftScore).replace(/[,\s]/g, ''));
  const rightNumber = Number(String(rightScore).replace(/[,\s]/g, ''));
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return leftNumber > rightNumber ? 'left' : 'right';
  }
  return null;
}

function rowsByPosition(observation) {
  return new Map(
    (observation?.players ?? []).map((row) => [`${row.side}:${row.slot}`, row])
  );
}

/** Merge Detail and Battle Data observations by side+slot, never by array index. */
export function mergeMatchObservations(observations = {}) {
  const detail = observations.detail ?? null;
  const battle = observations['battle-data'] ?? observations.battleData ?? null;
  const detailRows = rowsByPosition(detail);
  const battleRows = rowsByPosition(battle);
  const players = [];
  const conflicts = [];
  for (const side of MATCH_SIDES) {
    for (let slot = 1; slot <= 5; slot += 1) {
      const position = `${side}:${slot}`;
      const first = detailRows.get(position) ?? battleRows.get(position) ?? {};
      const second = detailRows.has(position) && battleRows.has(position)
        ? battleRows.get(position)
        : {};
      const detailName = textValue(detailRows.get(position)?.name);
      const battleName = textValue(battleRows.get(position)?.name);
      if (detailName && battleName && detailName !== battleName) {
        conflicts.push({ field: `${position}.name`, detail: detailName, battle: battleName });
      }
      const row = {
        side,
        slot,
        name: firstValue(detailName, battleName),
        level: firstValue(detailRows.get(position)?.level, battleRows.get(position)?.level),
      };
      if (detail) {
        for (const field of ['score', 'kos', 'assists', 'performance']) {
          row[field] = firstValue(detailRows.get(position)?.[field]);
        }
      }
      if (battle) {
        for (const field of ['damageDealt', 'damageDealtPct', 'damageTaken', 'damageTakenPct', 'healing', 'healingPct']) {
          row[field] = firstValue(battleRows.get(position)?.[field]);
        }
      }
      row.confidence = {
        ...(detailRows.get(position)?.confidence ?? {}),
        ...(battleRows.get(position)?.confidence ?? {}),
      };
      players.push(row);
    }
  }
  const leftScore = firstValue(detail?.teamScores?.left, battle?.teamScores?.left);
  const rightScore = firstValue(detail?.teamScores?.right, battle?.teamScores?.right);
  const leftLabel = firstValue(detail?.resultLabels?.left, battle?.resultLabels?.left);
  const rightLabel = firstValue(detail?.resultLabels?.right, battle?.resultLabels?.right);
  const winner = inferWinner({
    leftLabel,
    rightLabel,
    leftScore,
    rightScore,
  });
  return {
    sourceFingerprint: null,
    source: 'ocr',
    observedAt: new Date().toISOString(),
    confirmed: false,
    winner,
    teamScores: { left: leftScore, right: rightScore },
    players,
    conflicts,
    rawObservation: {
      detail: detail?.rawObservation ?? null,
      battleData: battle?.rawObservation ?? null,
    },
  };
}
