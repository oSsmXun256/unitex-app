/**
 * OCRモデルとORTランタイムのロード。
 *
 * - モデル(.onnx)と辞書は Cache Storage API で明示キャッシュ
 *   (2回目以降のロードを高速化。HTTPキャッシュと二重でも問題ない)
 * - 進捗コールバックでUIへ状態を報告する
 *
 * 依存: Fetch / Cache API のみ(ORT本体のロードは engine.js)。
 */

const CACHE_NAME = 'unitex-ocr-models-v1';

const MODEL_URLS = Object.freeze({
  det: '/ocr/models/det.onnx',
  rec: '/ocr/models/rec.onnx',
  dict: '/ocr/models/ppocrv5_dict.txt',
});

/**
 * @param {keyof typeof MODEL_URLS} key
 * @param {(status: string) => void} [onProgress]
 * @returns {Promise<ArrayBuffer|string>} モデルはArrayBuffer、辞書は文字列
 */
export async function loadAsset(key, onProgress = () => {}) {
  const url = MODEL_URLS[key];
  onProgress(`checking cache: ${url}`);
  let cache = null;
  try {
    cache = await caches.open(CACHE_NAME);
  } catch {
    // Cache APIが使えない環境(file: / プライベートモード等)はHTTPキャッシュに任せる
    cache = null;
  }

  if (cache) {
    const cached = await cache.match(url);
    if (cached) {
      onProgress(`cache hit: ${url}`);
      return key === 'dict' ? await cached.text() : await cached.arrayBuffer();
    }
  }

  onProgress(`downloading: ${url}`);
  const response = await fetch(url, { cache: 'default' });
  if (!response.ok) {
    throw new Error(`モデルの取得に失敗しました: ${url} (HTTP ${response.status})。npm run ocr:setup を実行してください`);
  }
  if (key === 'dict') {
    const text = await response.text();
    if (cache) {
      try {
        await cache.put(url, new Response(text));
      } catch {}
    }
    return text;
  }
  const buffer = await response.arrayBuffer();
  if (cache) {
    try {
      await cache.put(url, new Response(buffer.slice(0)));
    } catch {}
  }
  return buffer;
}

/** 全モデル+辞書をロードする */
export async function loadModels(onProgress = () => {}) {
  const [detBuffer, recBuffer, dictText] = await Promise.all([
    loadAsset('det', onProgress),
    loadAsset('rec', onProgress),
    loadAsset('dict', onProgress),
  ]);
  return { detBuffer, recBuffer, dictText };
}

/** デバッグ用: キャッシュ済みモデルの有無を確認 */
export async function modelsCached() {
  try {
    const cache = await caches.open(CACHE_NAME);
    const results = await Promise.all(Object.values(MODEL_URLS).map((url) => cache.match(url)));
    return results.every(Boolean);
  } catch {
    return false;
  }
}
