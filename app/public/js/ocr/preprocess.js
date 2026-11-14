/**
 * OCR前処理: 元画像(ImageBitmap)からROI cropを作り、det/rec入力テンソルへ変換する。
 *
 * 設計:
 * - 元画像は書き換えない。cropは作業用canvasに描画する一時画像
 * - 画像全体のコピーを作らない(ROI単位で必要部分だけ処理)
 * - PP-OCR仕様どおり BGR + 各モデル固有の正規化を行う
 *   - det: /255, (x-mean)/std (ImageNet係数)
 *   - rec: (x/255 - 0.5)/0.5, 高さ48, 幅はアスペクト維持で32の倍数にゼロパディング
 */

const DET_LONG_SIDE = 960;
const REC_HEIGHT = 48;
const REC_MAX_WIDTH = 3200;

// crop用とリサイズ用のcanvasを分離する(同一canvasの使い回しは
// リサイズ時にビットマップがクリアされ、空画像がOCRされる事故になる)
let cropCanvas = null;
let resizeCanvas = null;

function makeCanvas(existing, width, height) {
  const canvas = existing ?? document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * ImageBitmapからROIをcropする(ネイティブ解像度のまま)。
 * @returns {HTMLCanvasElement} crop用作業canvas(次のcropRegion呼び出しで上書きされる。
 * canvasToRecInput/canvasToDetInputとは別のcanvasなのでリサイズしても壊れない)
 */
export function cropRegion(bitmap, box) {
  cropCanvas = makeCanvas(cropCanvas, box.width, box.height);
  const ctx = cropCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, box.width, box.height);
  ctx.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
  return cropCanvas;
}

/**
 * cropをdet入力(長辺960, 32の倍数にパディング)へ変換する。
 * @returns {{ data: Float32Array, width: number, height: number, scaleX: number, scaleY: number }}
 */
export function canvasToDetInput(canvas) {
  const scale = Math.min(DET_LONG_SIDE / Math.max(canvas.width, canvas.height), 4);
  let width = Math.max(32, Math.round(canvas.width * scale));
  let height = Math.max(32, Math.round(canvas.height * scale));
  width = Math.ceil(width / 32) * 32;
  height = Math.ceil(height / 32) * 32;
  resizeCanvas = makeCanvas(resizeCanvas, width, height);
  const ctx = resizeCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(canvas, 0, 0, width, height);
  return {
    ...imageToDetTensor(ctx, width, height),
    scaleX: width / canvas.width,
    scaleY: height / canvas.height,
  };
}

/**
 * cropをrec入力(高さ48、幅はアスペクト維持+32倍数ゼロパディング)へ変換する。
 * @returns {{ data: Float32Array, width: number }}
 */
export function canvasToRecInput(canvas, { contrastBoost = false } = {}) {
  const ratio = canvas.width / canvas.height;
  let width = Math.max(16, Math.min(REC_MAX_WIDTH, Math.round(REC_HEIGHT * ratio)));
  width = Math.ceil(width / 32) * 32;
  resizeCanvas = makeCanvas(resizeCanvas, width, REC_HEIGHT);
  const ctx = resizeCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, width, REC_HEIGHT);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, width, REC_HEIGHT);
  return imageToRecTensor(ctx, width, REC_HEIGHT, { contrastBoost });
}

/** ImageData → det入力テンソル (CHW, BGR, ImageNet正規化) */
function imageToDetTensor(ctx, width, height) {
  const imageData = ctx.getImageData(0, 0, width, height);
  const pixels = imageData.data;
  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  const plane = width * height;
  const data = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i += 1) {
    const r = pixels[i * 4] / 255;
    const g = pixels[i * 4 + 1] / 255;
    const b = pixels[i * 4 + 2] / 255;
    data[i] = (b - mean[2]) / std[2]; // B
    data[plane + i] = (g - mean[1]) / std[1]; // G
    data[2 * plane + i] = (r - mean[0]) / std[0]; // R
  }
  return { data, width, height };
}

/** ImageData → rec入力テンソル (CHW, BGR, (x/255-0.5)/0.5) */
function imageToRecTensor(ctx, width, height, { contrastBoost = false } = {}) {
  const imageData = ctx.getImageData(0, 0, width, height);
  const pixels = imageData.data;
  const plane = width * height;
  const data = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i += 1) {
    let r = pixels[i * 4] / 255;
    let g = pixels[i * 4 + 1] / 255;
    let b = pixels[i * 4 + 2] / 255;
    if (contrastBoost) {
      // 暗いUIの薄い文字をやや引き上げる(hard thresholdは使わない)
      r = Math.min(1, Math.max(0, (r - 0.5) * 1.25 + 0.5));
      g = Math.min(1, Math.max(0, (g - 0.5) * 1.25 + 0.5));
      b = Math.min(1, Math.max(0, (b - 0.5) * 1.25 + 0.5));
    }
    data[i] = (b - 0.5) / 0.5; // B
    data[plane + i] = (g - 0.5) / 0.5; // G
    data[2 * plane + i] = (r - 0.5) / 0.5; // R
  }
  return { data, width };
}

/**
 * rec用の文字whitelist。
 * numeric: 数字 + 小数点/カンマ/スラッシュ/パーセント/k表記 + 空白
 * id: UID (#XXXXXXX) 用の英数字
 */
export const WHITELISTS = Object.freeze({
  numeric: '0123456789.,/%kKmM:/ ',
  id: '#:ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ',
  text: null,
  name: null,
});

/** 作業canvasの参照を解放(明示的なGCヒント) */
export function releaseWorkCanvas() {
  for (const canvas of [cropCanvas, resizeCanvas]) {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  cropCanvas = null;
  resizeCanvas = null;
}
