/**
 * Match Historyゾーンの動的行検出(pure関数のみ)。
 *
 * 固定Y(HISTORY_ROW_YS)の代わりに、ゾーン全体へdetを1回実行したボックスを
 * y-center距離でクラスタリングして行を復元し、既知カラムレイアウトを
 * 行高スケールに応じてパラメータ的に当てはめる。
 * バッジ有無で行Yがずれる画面でも3行確実に読める方が壊れた5行より良い。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

import { TIGHT_PAD, MICRO_PAD } from './regions.js';

/** この品質を下回る行は読まない(ノイズ行の誤読防止) */
export const MIN_ROW_QUALITY = 0.35;
/** 左端カラム風ボックスとみなすx割合(ゾーン幅の先頭30%以内) */
export const LEFT_COLUMN_FRACTION = 0.3;
/** 「十分な総幅」の基準(ゾーン幅に対する比)。これを満たさない行は縮小評価 */
export const ENOUGH_WIDTH_FRACTION = 0.5;
/** 左端カラム風ボックスが無い行への乗算ペナルティ */
export const LEFT_MISSING_PENALTY = 0.6;
/** 妥当行高の下限(中央行ピッチに対する比)。断片スラブ(半分高の破片)を棄却する */
export const ROW_HEIGHT_MIN_RATIO = 0.55;
/** 妥当行高の上限(中央行ピッチに対する比)。複数行の結合過多を棄却する */
export const ROW_HEIGHT_MAX_RATIO = 1.7;
/** フル行エビデンス: 右端がゾーン幅のこの比に届かない行は棄却する */
export const FULL_ROW_RIGHT_EXTENT_FRACTION = 0.8;

/** 参照解像度でのhistoryゾーン (806,862)-(1460,1436) */
export const REF_HISTORY_ZONE = Object.freeze({ x: 806, y: 862, width: 654, height: 574 });

/** 参照行高(px)。HISTORY_ROW_YSの平均間隔ベース */
export const REF_ROW_HEIGHT = 121;

/**
 * 参照解像度でのカラム定義。
 * dy/dyAlt等は行上端からのオフセット。xはソース座標。
 */
export const HISTORY_COLUMNS = Object.freeze([
  { key: 'time', x: 818, dy: 12, h: 34, w: 112, mode: 'text', pad: TIGHT_PAD, multiLine: true },
  { key: 'map', x: 818, dy: 51, h: 16, w: 132, mode: 'text', pad: TIGHT_PAD },
  { key: 'mode', x: 818, dy: 66, h: 16, w: 62, mode: 'text', pad: TIGHT_PAD },
  { key: 'badge', x: 820, dy: 81, h: 18, w: 112, mode: 'text', optional: true },
  // レベルバッジはバッジ行(+66..+84)とノーバッジ行(+60..+77)で位置が違う
  { key: 'level', x: 982, dy: 66, h: 18, w: 20, altDy: 60, altH: 17, mode: 'numeric', pad: MICRO_PAD },
  { key: 'topValue', x: 1078, dy: 27, h: 22, w: 50, mode: 'numeric', pad: TIGHT_PAD },
  { key: 'bottomValue', x: 1078, dy: 58, h: 22, w: 50, mode: 'numeric', pad: TIGHT_PAD },
  { key: 'kda', x: 1165, dy: 34, h: 17, w: 90, mode: 'numeric', pad: TIGHT_PAD },
  { key: 'damage', x: 1292, dy: 30, h: 16, w: 46, pctDy: 47, pctH: 12, mode: 'numeric', pad: TIGHT_PAD },
  { key: 'damageTaken', x: 1349, dy: 30, h: 16, w: 46, pctDy: 47, pctH: 12, mode: 'numeric', pad: TIGHT_PAD },
  { key: 'healing', x: 1402, dy: 30, h: 16, w: 46, pctDy: 47, pctH: 12, mode: 'numeric', pad: TIGHT_PAD },
]);

const clamp01 = (value) => Math.min(1, Math.max(0, value));

/**
 * detボックスを行へクラスタリングする(y-center距離 < minGapPx でマージ)。
 *
 * @param {Array<{x:number,y:number,width:number,height:number,score:number}>} boxes ソース座標ボックス
 * @param {{ minGapPx?: number, minRowWidthPx?: number }} [options]
 * @returns {Array<{top:number,bottom:number,boxes:Array,score:number,extent:number}>} top昇順
 */
export function clusterIntoRows(boxes, { minGapPx = 14, minRowWidthPx = 40 } = {}) {
  const items = (Array.isArray(boxes) ? boxes : [])
    .filter((b) => b && Number.isFinite(b.y) && Number.isFinite(b.x))
    .map((b) => ({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      score: Number.isFinite(b.score) ? b.score : 0,
    }));

  items.sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2) || a.x - b.x);

  const clusters = [];
  for (const box of items) {
    const centerY = box.y + box.height / 2;
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(centerY - last.sumCenterY / last.count) < minGapPx) {
      last.items.push(box);
      last.sumCenterY += centerY;
      last.count += 1;
    } else {
      clusters.push({ items: [box], sumCenterY: centerY, count: 1 });
    }
  }

  return clusters
    .map((cluster) => {
      const sortedBoxes = [...cluster.items].sort((a, b) => a.x - b.x);
      const left = Math.min(...sortedBoxes.map((b) => b.x));
      const right = Math.max(...sortedBoxes.map((b) => b.x + b.width));
      const top = Math.min(...sortedBoxes.map((b) => b.y));
      const bottom = Math.max(...sortedBoxes.map((b) => b.y + b.height));
      const score =
        sortedBoxes.reduce((sum, b) => sum + b.score, 0) / Math.max(1, sortedBoxes.length);
      return {
        top: Math.round(top),
        bottom: Math.round(bottom),
        boxes: sortedBoxes,
        score,
        extent: right - left,
      };
    })
    .filter((row) => row.extent >= minRowWidthPx)
    .sort((a, b) => a.top - b.top);
}

/**
 * 行品質ヒューリスティック(0..1)。
 * 平均ボックススコア × 左端カラム風ボックスの有無(xがゾーン幅の先頭30%以内)
 * × 十分な総幅(ゾーン幅の50%基準。ENOUGH_WIDTH_FRACTION=0.5)。
 *
 * @param {{top:number,bottom:number,boxes:Array,score:number,extent?:number}} row
 * @param {{x:number,width:number}} [zoneRef] ゾーンのピクセル位置(省略時は行自身のbbox基準)
 * @returns {number} 0..1
 */
export function rowQuality(row, zoneRef = null) {
  if (!row || !Array.isArray(row.boxes) || row.boxes.length === 0) return 0;
  const left = zoneRef?.x ?? Math.min(...row.boxes.map((b) => b.x));
  const zoneWidth = zoneRef?.width ?? Math.max(
    1,
    Math.max(...row.boxes.map((b) => b.x + b.width)) - left
  );
  if (!(zoneWidth > 0)) return 0;
  const meanScore =
    row.score ??
    row.boxes.reduce((sum, b) => sum + (Number.isFinite(b.score) ? b.score : 0), 0) /
      row.boxes.length;
  const hasLeftColumnBox = row.boxes.some((b) => (b.x - left) / zoneWidth <= LEFT_COLUMN_FRACTION);
  const extent =
    row.extent ?? Math.max(...row.boxes.map((b) => b.x + b.width)) -
    Math.min(...row.boxes.map((b) => b.x));
  const widthFactor = Math.min(1, extent / (zoneWidth * ENOUGH_WIDTH_FRACTION));
  return clamp01(meanScore * (hasLeftColumnBox ? 1 : LEFT_MISSING_PENALTY) * widthFactor);
}

/**
 * 検出された行へ参照カラムレイアウトを当てはめ、ピクセル空間のセルROIを作る。
 * 縦オフセット・高さは rowHeight/refRowHeight 倍、横(x位置・セル幅)は
 * ゾーン幅/参照ゾーン幅 倍へ線形写像する(低解像度captureで隣接列が
 * 重ならないよう幅も解像度スケールに追従させる)。
 *
 * @param {{top:number,bottom:number}} row
 * @param {{x:number,y:number,width:number,height:number}} zoneBox ゾーンのピクセルボックス
 * @returns {Object<string, {box:{x,y,width,height}, altBox?:{x,y,width,height}, mode:string, pad?:Object, optional?:boolean, multiLine?:boolean}>}
 *          historyRow()と同じフィールド名(time..healingPct)
 */
export function deriveRowRoi(row, zoneBox) {
  if (!row || !zoneBox) return {};
  const rowTop = row.top ?? 0;
  const rowHeight = Math.max(1, (row.bottom ?? rowTop) - rowTop);
  const scale = Math.min(2, Math.max(0.5, rowHeight / REF_ROW_HEIGHT));
  const widthScale = zoneBox.width > 0 ? zoneBox.width / REF_HISTORY_ZONE.width : 1;

  const pixelX = (refX) =>
    Math.round(zoneBox.x + ((refX - REF_HISTORY_ZONE.x) / REF_HISTORY_ZONE.width) * zoneBox.width);
  const pixelY = (dy) => Math.round(rowTop + dy * scale);
  const pixelH = (h, min = 4) => Math.max(min, Math.round(h * scale));
  const pixelW = (w, min = 1) => Math.max(min, Math.round(w * widthScale));

  const roi = {};
  for (const column of HISTORY_COLUMNS) {
    const cell = {
      box: {
        x: pixelX(column.x),
        y: pixelY(column.dy),
        width: pixelW(column.w),
        height: pixelH(column.h),
      },
      mode: column.mode,
      label: column.key,
    };
    if (column.pad) cell.pad = column.pad;
    if (column.multiLine) cell.multiLine = true;
    if (column.optional) cell.optional = true;
    if (column.altDy != null) {
      cell.altBox = {
        x: cell.box.x,
        y: pixelY(column.altDy),
        width: cell.box.width,
        height: pixelH(column.altH ?? column.h, 3),
      };
    }
    roi[column.key] = cell;
    if (column.pctDy != null) {
      roi[`${column.key}Pct`] = {
        box: {
          x: cell.box.x,
          y: pixelY(column.pctDy),
          width: pixelW(column.w),
          height: pixelH(column.pctH ?? 12, 3),
        },
        mode: column.mode,
        label: `${column.key}Pct`,
        ...(column.pad ? { pad: column.pad } : {}),
      };
    }
  }
  return roi;
}

/**
 * 連続する行top間隔(行ピッチ)の中央値を返す。
 * rowsはtop昇順前提(clusterIntoRowsの出力)。正の間隔のみを採用し、
 * 有効なペアが無い・1行のみの場合はREF_ROW_HEIGHTを返す。
 *
 * @param {Array<{top:number}>} rows
 * @returns {number} 中央行ピッチ(px)
 */
export function medianRowPitch(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const pitches = [];
  for (let i = 1; i < list.length; i += 1) {
    const prevTop = list[i - 1]?.top;
    const curTop = list[i]?.top;
    if (!Number.isFinite(prevTop) || !Number.isFinite(curTop)) continue;
    const gap = curTop - prevTop;
    if (gap > 0) pitches.push(gap);
  }
  if (!pitches.length) return REF_ROW_HEIGHT;
  const sorted = [...pitches].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return med > 0 ? med : REF_ROW_HEIGHT;
}

/**
 * 単一行の妥当性判定(F1):
 *   1) 行高が [ROW_HEIGHT_MIN_RATIO, ROW_HEIGHT_MAX_RATIO] × 参照ピッチ 内
 *      (1視覚エントリを縦断片化した半分高スラブ・結合過多行を棄却)
 *   2) フル行エビデンス: 右端がゾーン幅のFULL_ROW_RIGHT_EXTENT_FRACTION以上
 *      かつ左端カラム風ボックス(rowQualityと同じLEFT_COLUMN_FRACTION基準)を持つ
 *
 * @param {{top:number,bottom:number,boxes:Array}} row
 * @param {number} refPitch 参照行ピッチ(medianRowPitchの結果等)
 * @param {{x:number,width:number}} [zoneRef] ゾーンのピクセル位置(省略時は行自身のbbox基準)
 * @returns {boolean}
 */
export function isPlausibleRow(row, refPitch, zoneRef = null) {
  if (!row || !Array.isArray(row.boxes) || row.boxes.length === 0) return false;
  if (!(Number.isFinite(refPitch) && refPitch > 0)) return false;
  const zoneX = Number.isFinite(zoneRef?.x) ? zoneRef.x : Math.min(...row.boxes.map((b) => b.x));
  const zoneWidth = Number.isFinite(zoneRef?.width)
    ? zoneRef.width
    : Math.max(1, Math.max(...row.boxes.map((b) => b.x + b.width)) - zoneX);
  if (!(zoneWidth > 0)) return false;

  const top = Number.isFinite(row.top) ? row.top : Math.min(...row.boxes.map((b) => b.y));
  const bottom = Number.isFinite(row.bottom) ? row.bottom : Math.max(...row.boxes.map((b) => b.y + b.height));
  const height = bottom - top;
  if (height < ROW_HEIGHT_MIN_RATIO * refPitch || height > ROW_HEIGHT_MAX_RATIO * refPitch) {
    return false;
  }

  const rightExtent = Math.max(...row.boxes.map((b) => b.x + b.width)) - zoneX;
  if (rightExtent < zoneWidth * FULL_ROW_RIGHT_EXTENT_FRACTION) return false;
  const hasLeftColumnBox = row.boxes.some((b) => (b.x - zoneX) / zoneWidth <= LEFT_COLUMN_FRACTION);
  return hasLeftColumnBox;
}

/**
 * クラスタ済み行配列から妥当な行だけを抽出する(F1の受け口。テストからも参照)。
 * 参照ピッチは「検出行の中央値」ではなく絶対基準(REF_ROW_HEIGHT × ゾーン高さ比)を
 * 使う。断片化が全行で均一に起きた場合、中央値ベースでは破片同士が整合して
 * 通過してしまう(自己整合問題)ため、実画像での誤ROIを防ぐために絶対基準とする。
 *
 * @param {Array<{top:number,bottom:number,boxes:Array}>} rows clusterIntoRows出力(top昇順)
 * @param {{x:number,width:number,height?:number}} [zoneBox] historyゾーンのピクセルボックス
 * @returns {Array<{top:number,bottom:number,boxes:Array}>} 妥当性を満たす行(top昇順を維持)
 */
export function plausibleRows(rows, zoneBox = null) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!list.length) return [];
  const zoneHeightRatio =
    Number.isFinite(zoneBox?.height) && zoneBox.height > 0
      ? zoneBox.height / REF_HISTORY_ZONE.height
      : 1;
  const refPitch = REF_ROW_HEIGHT * zoneHeightRatio;
  return list.filter((row) => isPlausibleRow(row, refPitch, zoneBox));
}
