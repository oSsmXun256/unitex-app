/**
 * OCRエンジン: onnxruntime-web のブートストラップと det/rec 推論。
 *
 * - ort.webgpu.min.js (WASM+WebGPUバンドル) を動的にロード
 * - backend判定: navigator.gpu とアダプタ情報を取得し、
 *   実際にWebGPUセッションが作れるかで確定させる
 * - backendはモデル(det/rec)ごとに記録する。片方だけfallbackした場合
 *   「Mixed: det=WebGPU / rec=WASM」と表示し、debug JSONにも実値を残す
 * - WebGPU不可 → WASM(CPU) fallback
 * - テンソルは例外経路を含めて必ずdisposeする(GPUメモリ解放)
 */

const ORT_SCRIPT_URL = '/ocr/ort/ort.webgpu.min.js';
const ORT_WASM_PATHS = '/ocr/ort/';

let ortPromise = null;

/** ortグローバルをロードして返す(複数回呼んでも1回だけロード) */
export function loadOrt() {
  if (ortPromise) return ortPromise;
  ortPromise = new Promise((resolve, reject) => {
    if (window.ort) {
      resolve(window.ort);
      return;
    }
    const script = document.createElement('script');
    script.src = ORT_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      if (window.ort) {
        resolve(window.ort);
      } else {
        reject(new Error('onnxruntime-web のロードに失敗しました (window.ort がありません)'));
      }
    };
    script.onerror = () =>
      reject(new Error('onnxruntime-web のロードに失敗しました。npm run ocr:setup を実行してください'));
    document.head.appendChild(script);
  }).catch((error) => {
    ortPromise = null; // 一時的なロード失敗で再試行不能になるのを防ぐ
    throw error;
  });
  return ortPromise;
}

/**
 * WebGPUアダプタの情報を取得する。
 * @returns {Promise<{available: boolean, description: string}>}
 *   description 例: "GPU: WebGPU / nvidia (ampere)"
 */
export async function probeGpu() {
  if (!('gpu' in navigator) || !navigator.gpu) {
    return { available: false, description: null };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      return { available: false, description: null };
    }
    const info = adapter.info ?? {};
    const parts = [info.vendor, info.architecture || info.device || info.description]
      .filter(Boolean)
      .join(' ');
    return {
      available: true,
      adapter,
      description: parts ? `GPU: WebGPU / ${parts}` : 'GPU: WebGPU',
    };
  } catch {
    return { available: false, description: null };
  }
}

/**
 * セッションを作る。preferWebgpu なら webgpu 単独で試し、
 * 失敗したら wasm へフォールバックする(実際に使われたbackendを返す)。
 * テスト用にexportしている(unit testからfallback経路を検証する)。
 */
export async function createSession(ort, modelBuffer, preferWebgpu) {
  if (preferWebgpu) {
    try {
      const session = await ort.InferenceSession.create(modelBuffer, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all',
      });
      return { session, backend: 'webgpu' };
    } catch (error) {
      console.warn('[ocr] WebGPU session failed, falling back to wasm:', error.message);
    }
  }
  const session = await ort.InferenceSession.create(modelBuffer, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  return { session, backend: 'wasm' };
}

/**
 * det/recの実backendからUI表示ラベルを作る(純粋関数)。
 * - 両方webgpu: GPU説明
 * - 両方wasm: CPU fallback
 * - 混在: Mixed: det=WebGPU / rec=WASM
 */
export function formatBackendLabel(backends, gpuDescription) {
  const { det, rec } = backends ?? {};
  const label = (backend) => (backend === 'webgpu' ? 'WebGPU' : 'WASM');
  if (det === 'webgpu' && rec === 'webgpu') {
    return gpuDescription || 'GPU: WebGPU';
  }
  if (det !== 'webgpu' && rec !== 'webgpu') {
    return 'CPU fallback (WebGPU unavailable / WASM)';
  }
  return `Mixed: det=${label(det)} / rec=${label(rec)}`;
}

/**
 * OCRエンジンを初期化する。
 * @param {(status: string) => void} onProgress
 * @returns {Promise<OcrEngine>}
 */
export async function createEngine(onProgress = () => {}) {
  const started = performance.now();
  onProgress('loading onnxruntime-web...');
  const ort = await loadOrt();
  ort.env.wasm.wasmPaths = ORT_WASM_PATHS;
  ort.env.wasm.numThreads = 1; // COOP/COEPなしで動かす(シングルスレッドWASM)
  ort.env.logLevel = 'error';

  onProgress('probing WebGPU...');
  const gpu = await probeGpu();

  const { loadModels } = await import('./model-loader.js');
  onProgress('loading OCR models (det + rec + dict)...');
  const models = await loadModels((status) => onProgress(status));

  onProgress(`creating det session (${gpu.available ? 'webgpu' : 'wasm'})...`);
  const det = await createSession(ort, models.detBuffer, gpu.available);
  onProgress(`creating rec session (${det.backend})...`);
  const rec = await createSession(ort, models.recBuffer, det.backend === 'webgpu');

  const backends = Object.freeze({ det: det.backend, rec: rec.backend });
  const backendLabel = formatBackendLabel(backends, gpu.description);
  onProgress(`engine ready (${backendLabel})`);

  const dictLines = models.dictText
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0);
  // PP-OCRラベル: [blank, ...dict, ' ']
  const labels = [String.fromCharCode(0), ...dictLines, ' '];

  return new OcrEngine(
    ort,
    det.session,
    rec.session,
    labels,
    backends,
    backendLabel,
    gpu,
    performance.now() - started
  );
}

export class OcrEngine {
  /**
   * @param {Object} ort
   * @param {Object} detSession
   * @param {Object} recSession
   * @param {string[]} labels
   * @param {{det: string, rec: string}} backends モデルごとの実backend
   * @param {string} backendLabel UI表示用ラベル
   * @param {{available: boolean, description: string|null}} gpu
   * @param {number} loadMs
   */
  constructor(ort, detSession, recSession, labels, backends, backendLabel, gpu, loadMs) {
    this.ort = ort;
    this.detSession = detSession;
    this.recSession = recSession;
    this.labels = labels;
    this.backends = backends;
    this.backendLabel = backendLabel;
    this.gpu = gpu;
    this.loadMs = loadMs;
    this.numClasses = labels.length;
  }

  /** 互換用: 両モデルが同一backendのときその値(混在時は 'mixed') */
  get backend() {
    if (this.backends.det === this.backends.rec) return this.backends.det;
    return 'mixed';
  }

  /** テンソルdisposeの例外を握りつぶして後片付けを続行する */
  static safeDispose(tensor) {
    if (!tensor) return;
    try {
      tensor.dispose();
    } catch {
      // dispose中の例外は無視(二重dispose等)
    }
  }

  /**
   * detモデルでテキスト領域の確率マップを得る。
   * session.run が例外を投げても入出力テンソルは必ずdisposeされる。
   * @param {Float32Array} data CHW BGR正規化済み
   * @param {number} width
   * @param {number} height
   * @returns {Promise<{probMap: Float32Array, width: number, height: number, ms: number}>}
   */
  async runDet(data, width, height) {
    const tensor = new this.ort.Tensor('float32', data, [1, 3, height, width]);
    let results = null;
    const started = performance.now();
    try {
      const feeds = { [this.detSession.inputNames[0]]: tensor };
      results = await this.detSession.run(feeds);
      const ms = performance.now() - started;
      const outputName = this.detSession.outputNames[0];
      const output = results[outputName];
      const probMap = output.data instanceof Float32Array ? output.data : Float32Array.from(output.data);
      const dims = output.dims; // [1,1,H,W]
      return { probMap, width: dims[dims.length - 1], height: dims[dims.length - 2], ms };
    } finally {
      // 出力は全て解放(補助ヘッド追加時のリーク防止)、入力も必ず解放
      if (results) {
        for (const key of Object.keys(results)) {
          OcrEngine.safeDispose(results[key]);
        }
      }
      OcrEngine.safeDispose(tensor);
    }
  }

  /**
   * recモデルで1行テキストのCTCロジットを得る。
   * session.run が例外を投げても入出力テンソルは必ずdisposeされる。
   * @param {Float32Array} data CHW BGR正規化済み (3*48*W)
   * @param {number} width
   * @returns {Promise<{logits: Float32Array, frames: number, classes: number, ms: number}>}
   */
  async runRec(data, width) {
    const tensor = new this.ort.Tensor('float32', data, [1, 3, 48, width]);
    let results = null;
    const started = performance.now();
    try {
      const feeds = { [this.recSession.inputNames[0]]: tensor };
      results = await this.recSession.run(feeds);
      const ms = performance.now() - started;
      const output = results[this.recSession.outputNames[0]];
      const logits = output.data instanceof Float32Array ? output.data : Float32Array.from(output.data);
      const dims = output.dims; // [1, T, C]
      return { logits, frames: dims[dims.length - 2], classes: dims[dims.length - 1], ms };
    } finally {
      if (results) {
        for (const key of Object.keys(results)) {
          OcrEngine.safeDispose(results[key]);
        }
      }
      OcrEngine.safeDispose(tensor);
    }
  }

  async dispose() {
    await this.detSession.release();
    await this.recSession.release();
  }
}
