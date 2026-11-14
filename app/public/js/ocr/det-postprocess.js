/**
 * DBNet (PP-OCR det) 出力の後処理。
 *
 * 確率マップ (1,1,H,W) からテキスト領域の矩形を抽出する。
 * PaddleOCR公式の DBPostProcess と同じパラメータ
 * (thresh=0.3, box_thresh=0.6, max_candidates=1000, unclip_ratio=1.5)を使うが、
 * スクリーンショットは横書きテキスト前提のため回転最小矩形ではなく
 * 軸平行矩形 + unclip膨張で近似する。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

export const DB_PARAMS = Object.freeze({
  thresh: 0.3,
  boxThresh: 0.6,
  maxCandidates: 1000,
  unclipRatio: 1.5,
  minBoxSide: 2,
});

/**
 * @param {Float32Array} probMap 長さ H*W
 * @param {number} height
 * @param {number} width
 * @param {Object} [params] DB_PARAMS の上書き
 * @returns {Array<{x:number,y:number,width:number,height:number,score:number}>} probMap座標系の矩形(スコア降順)
 */
export function extractBoxes(probMap, height, width, params = DB_PARAMS) {
  const { thresh, boxThresh, maxCandidates, unclipRatio, minBoxSide } = params;

  // 1) 二値化 + 連結成分(BFS, 4近傍)
  const labels = new Int32Array(height * width).fill(-1);
  const stack = new Int32Array(height * width);
  const boxes = [];

  for (let start = 0; start < height * width; start += 1) {
    if (labels[start] !== -1 || probMap[start] <= thresh) continue;
    const componentId = boxes.length;
    if (componentId >= maxCandidates) break;

    stack[1] = start;
    labels[start] = componentId;
    let sp = 1;
    let minY = Math.floor(start / width);
    let maxY = minY;
    let minX = start % width;
    let maxX = minX;
    let sum = 0;
    let count = 0;

    while (sp > 0) {
      const index = stack[sp];
      sp -= 1;
      const y = Math.floor(index / width);
      const x = index % width;
      sum += probMap[index];
      count += 1;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;

      // 4近傍
      if (y > 0) {
        const n = index - width;
        if (labels[n] === -1 && probMap[n] > thresh) {
          labels[n] = componentId;
          stack[sp += 1] = n;
        }
      }
      if (y < height - 1) {
        const n = index + width;
        if (labels[n] === -1 && probMap[n] > thresh) {
          labels[n] = componentId;
          stack[sp += 1] = n;
        }
      }
      if (x > 0) {
        const n = index - 1;
        if (labels[n] === -1 && probMap[n] > thresh) {
          labels[n] = componentId;
          stack[sp += 1] = n;
        }
      }
      if (x < width - 1) {
        const n = index + 1;
        if (labels[n] === -1 && probMap[n] > thresh) {
          labels[n] = componentId;
          stack[sp += 1] = n;
        }
      }
    }
    const boxWidth = maxX - minX + 1;
    const boxHeight = maxY - minY + 1;
    if (boxWidth < minBoxSide || boxHeight < minBoxSide) continue;
    const score = count > 0 ? sum / count : 0;
    if (score < boxThresh) continue;

    // unclip: offset = area * ratio / perimeter (軸平行矩形近似)
    const area = boxWidth * boxHeight;
    const perimeter = 2 * (boxWidth + boxHeight);
    const offset = (area * unclipRatio) / perimeter;
    boxes.push({
      x: Math.max(0, minX - offset),
      y: Math.max(0, minY - offset),
      width: Math.min(width - Math.max(0, minX - offset), boxWidth + offset * 2),
      height: Math.min(height - Math.max(0, minY - offset), boxHeight + offset * 2),
      score,
    });
  }

  boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  return boxes;
}

/**
 * detをROI cropに適用した場合の、crop座標→元画像座標の変換。
 * @param {Array<{x:number,y:number,width:number,height:number,score:number}>} boxes
 * @param {{x:number,y:number,scaleX:number,scaleY:number}} mapping crop時のオフセットとスケール
 */
export function mapBoxesToSource(boxes, mapping) {
  return boxes.map((box) => ({
    x: box.x / mapping.scaleX + mapping.x,
    y: box.y / mapping.scaleY + mapping.y,
    width: box.width / mapping.scaleX,
    height: box.height / mapping.scaleY,
    score: box.score,
  }));
}
