import { REFERENCE_SIZE, toPixelBox } from './regions.js';

const SUMMARY_REFERENCE = Object.freeze({ x: 413, y: 731, width: 1080 });

function isSummaryPanelPixel(data, index) {
  const red = data[index];
  const green = data[index + 1];
  const blue = data[index + 2];
  return red >= 36 && red <= 50 && green >= 46 && green <= 65 && blue >= 68 && blue <= 95 && blue - red >= 25;
}

function panelRuns(imageData, y, minimumWidth) {
  const { data, width } = imageData;
  const runs = [];
  let start = -1;
  for (let x = 0; x <= width; x += 1) {
    const matches = x < width && isSummaryPanelPixel(data, (y * width + x) * 4);
    if (matches && start < 0) start = x;
    if (!matches && start >= 0) {
      if (x - start >= minimumWidth) runs.push({ x: start, width: x - start });
      start = -1;
    }
  }
  return runs;
}

function longestPanelRun(imageData, y) {
  return panelRuns(imageData, y, 1)
    .reduce((best, run) => (run.width > best.width ? run : best), { x: 0, width: 0 });
}

export function layoutFromSummaryBox(box) {
  if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y) || !Number.isFinite(box.width) || box.width <= 0) {
    return null;
  }
  const scale = box.width / SUMMARY_REFERENCE.width;
  return {
    scale,
    offsetX: box.x - SUMMARY_REFERENCE.x * scale,
    offsetY: box.y - SUMMARY_REFERENCE.y * scale,
    source: 'summary-card',
  };
}

/**
 * UniteAPIのサマリーカードを画像色から検出し、基準画像座標への変換を返す。
 * 全ページ高さやDPIではなく実コンテンツを基準にするため、高DPIキャプチャや
 * フッター量の違うフルページ画像でも同じROIを使える。
 */
export function detectProfileLayout(bitmap) {
  if (!bitmap?.width || !bitmap?.height) return null;
  const scanScale = Math.min(1, 1000 / bitmap.width);
  const width = Math.max(1, Math.round(bitmap.width * scanScale));
  const height = Math.max(1, Math.round(bitmap.height * scanScale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);

  const rows = [];
  const minY = Math.floor(height * 0.28);
  const maxY = Math.min(height - 1, Math.ceil(height * 0.48));
  for (let y = minY; y <= maxY; y += 1) {
    const run = longestPanelRun(imageData, y);
    const center = run.x + run.width / 2;
    if (
      run.width >= width * 0.35 &&
      run.width <= width * 0.8 &&
      center >= width * 0.4 &&
      center <= width * 0.6
    ) {
      rows.push({ y, ...run });
    }
  }
  if (!rows.length) return null;

  const maxGap = Math.max(4, Math.round(35 * scanScale));
  const groups = [];
  let group = null;
  for (const row of rows) {
    if (!group || row.y - group.lastY > maxGap) {
      group = { firstY: row.y, lastY: row.y, rows: [row] };
      groups.push(group);
    } else {
      group.lastY = row.y;
      group.rows.push(row);
    }
  }
  const candidate = groups
    .filter((item) => item.lastY - item.firstY >= Math.max(24, Math.round(70 * scanScale)))
    .sort((a, b) => (b.lastY - b.firstY) - (a.lastY - a.firstY))[0];
  if (!candidate) return null;
  const widest = candidate.rows.reduce((best, row) => (row.width > best.width ? row : best));
  const summaryBox = {
    x: widest.x / scanScale,
    y: candidate.firstY / scanScale,
    width: widest.width / scanScale,
  };
  const layout = layoutFromSummaryBox(summaryBox);
  if (!layout || layout.scale < 0.5 || layout.scale > 3) return null;

  const lowerY = Math.round((layout.offsetY + 850 * layout.scale) * scanScale);
  const lowerRuns = panelRuns(imageData, lowerY, Math.max(20, Math.round(50 * layout.scale * scanScale)))
    .filter((run) => run.x >= width * 0.15 && run.x <= width * 0.65);
  if (lowerRuns.length >= 2) {
    const inset = 2 * layout.scale;
    const leftX = layout.offsetX + 413 * layout.scale;
    const rightEdge = layout.offsetX + 1493 * layout.scale;
    const leftRight = (lowerRuns[0].x + lowerRuns[0].width) / scanScale + inset;
    const rightX = lowerRuns[1].x / scanScale - inset;
    if (leftRight > leftX && rightEdge > rightX && rightX > leftRight) {
      layout.season = { x: leftX, width: leftRight - leftX, referenceX: 413, referenceWidth: 371 };
      layout.history = { x: rightX, width: rightEdge - rightX, referenceX: 806, referenceWidth: 687 };
    }
  }
  return layout;
}

function scopedX(layout, scope, referenceX, referenceWidth) {
  const scoped = layout?.[scope];
  if (!scoped) {
    return {
      x: layout.offsetX + referenceX * layout.scale,
      width: referenceWidth * layout.scale,
    };
  }
  const scale = scoped.width / scoped.referenceWidth;
  return {
    x: scoped.x + (referenceX - scoped.referenceX) * scale,
    width: referenceWidth * scale,
  };
}

export function toProfilePixelBox(relBox, imageWidth, imageHeight, layout, scope = null) {
  if (!layout) return toPixelBox(relBox, imageWidth, imageHeight);
  const horizontal = scopedX(
    layout,
    scope,
    relBox.x * REFERENCE_SIZE.width,
    relBox.width * REFERENCE_SIZE.width
  );
  return {
    x: Math.round(horizontal.x),
    y: Math.round(layout.offsetY + relBox.y * REFERENCE_SIZE.height * layout.scale),
    width: Math.max(1, Math.round(horizontal.width)),
    height: Math.max(1, Math.round(relBox.height * REFERENCE_SIZE.height * layout.scale)),
  };
}

export function profilePixelBoxToRel(pixelBox, layout, scope = null) {
  if (!layout) return null;
  const scoped = layout[scope];
  const x = scoped
    ? scoped.referenceX + (pixelBox.x - scoped.x) / (scoped.width / scoped.referenceWidth)
    : (pixelBox.x - layout.offsetX) / layout.scale;
  const width = scoped
    ? pixelBox.width / (scoped.width / scoped.referenceWidth)
    : pixelBox.width / layout.scale;
  return {
    x: x / REFERENCE_SIZE.width,
    y: (pixelBox.y - layout.offsetY) / layout.scale / REFERENCE_SIZE.height,
    width: width / REFERENCE_SIZE.width,
    height: pixelBox.height / layout.scale / REFERENCE_SIZE.height,
  };
}
