/**
 * engine.js のunit test(モックortを使用)。
 *
 * レビュー対応(High 3, Medium 4):
 * - session.run が例外を投げても入力テンソルが必ずdisposeされること
 * - 出力テンソル(補助出力を含む全て)が例外経路を含めてdisposeされること
 * - WebGPUセッション生成失敗時にwasmへフォールバックすること
 * - backend表示ラベル(両GPU/両CPU/混在)が正しいこと
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OcrEngine, createSession, formatBackendLabel } from '../app/public/js/ocr/engine.js';

class MockTensor {
  constructor(type, data, dims) {
    this.type = type;
    this.data = data;
    this.dims = dims;
    this.disposeCalls = 0;
  }

  dispose() {
    this.disposeCalls += 1;
  }
}

function makeOutput({ data = new Float32Array(8), dims = [1, 1, 2, 4], breakDataAccess = false, disposeInvalidates = false } = {}) {
  const output = {
    dims,
    disposeCalls: 0,
    dispose() {
      this.disposeCalls += 1;
      if (disposeInvalidates) this.data = null; // dispose後の参照無効化をシミュレート
    },
  };
  if (breakDataAccess) {
    Object.defineProperty(output, 'data', {
      get() {
        throw new Error('data extraction failed');
      },
    });
  } else {
    output.data = data;
  }
  return output;
}

function makeSession({ throwOnRun = false, outputs } = {}) {
  return {
    inputNames: ['x'],
    outputNames: ['y'],
    runCalls: 0,
    async run() {
      this.runCalls += 1;
      if (throwOnRun) throw new Error('run failed');
      return outputs;
    },
  };
}

function makeEngine(detSession, recSession) {
  const ort = { Tensor: MockTensor };
  return new OcrEngine(ort, detSession, recSession, ['\0', 'a', ' '], { det: 'webgpu', rec: 'webgpu' }, 'GPU: test', { available: true, description: 'GPU: test' }, 100);
}

// ---- runDet / runRec のテンソル解放 ----

test('runDet: 成功時に入力と出力テンソルがdisposeされる', async () => {
  const output = makeOutput();
  const session = makeSession({ outputs: { y: output } });
  const engine = makeEngine(session, makeSession());
  const input = new MockTensor('float32', new Float32Array(12), [1, 3, 2, 2]);

  const originalTensor = MockTensor;
  // runDet内部で new this.ort.Tensor(...) されるため、スパイ用にラップする
  const created = [];
  const ProxyTensor = class extends MockTensor {
    constructor(...args) {
      super(...args);
      created.push(this);
    }
  };
  engine.ort = { Tensor: ProxyTensor };

  const result = await engine.runDet(input.data, 4, 2);
  assert.equal(result.width, 4);
  assert.equal(result.height, 2);
  assert.ok(result.probMap instanceof Float32Array);
  assert.equal(output.disposeCalls, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].disposeCalls, 1);
  void originalTensor;
});

test('runDet: run()がthrowしても入力テンソルがdisposeされる', async () => {
  const session = makeSession({ throwOnRun: true });
  const engine = makeEngine(session, makeSession());
  const created = [];
  engine.ort = {
    Tensor: class extends MockTensor {
      constructor(...args) {
        super(...args);
        created.push(this);
      }
    },
  };

  await assert.rejects(() => engine.runDet(new Float32Array(12), 4, 2), /run failed/);
  assert.equal(created.length, 1);
  assert.equal(created[0].disposeCalls, 1);
});

test('runDet: 複数出力がある場合も全てdisposeされる', async () => {
  const main = makeOutput();
  const auxiliary = makeOutput({ dims: [1, 2] });
  const session = makeSession({ outputs: { y: main, aux: auxiliary } });
  const engine = makeEngine(session, makeSession());
  const created = [];
  engine.ort = {
    Tensor: class extends MockTensor {
      constructor(...args) {
        super(...args);
        created.push(this);
      }
    },
  };

  await engine.runDet(new Float32Array(12), 4, 2);
  assert.equal(main.disposeCalls, 1);
  assert.equal(auxiliary.disposeCalls, 1);
  assert.equal(created[0].disposeCalls, 1);
});

test('runRec: 成功時に入力と出力テンソルがdisposeされる', async () => {
  const output = makeOutput({ data: new Float32Array(6), dims: [1, 2, 3] });
  const session = makeSession({ outputs: { y: output } });
  const engine = makeEngine(makeSession(), session);
  const created = [];
  engine.ort = {
    Tensor: class extends MockTensor {
      constructor(...args) {
        super(...args);
        created.push(this);
      }
    },
  };

  const result = await engine.runRec(new Float32Array(6), 2);
  assert.equal(result.frames, 2);
  assert.equal(result.classes, 3);
  assert.equal(output.disposeCalls, 1);
  assert.equal(created[0].disposeCalls, 1);
});

test('runRec: 出力dataの取り出しに失敗しても出力と入力がdisposeされる', async () => {
  const output = makeOutput({ breakDataAccess: true });
  const session = makeSession({ outputs: { y: output } });
  const engine = makeEngine(makeSession(), session);
  const created = [];
  engine.ort = {
    Tensor: class extends MockTensor {
      constructor(...args) {
        super(...args);
        created.push(this);
      }
    },
  };

  await assert.rejects(() => engine.runRec(new Float32Array(6), 2), /data extraction failed/);
  assert.equal(output.disposeCalls, 1);
  assert.equal(created[0].disposeCalls, 1);
});

test('runDet: dispose後にdataへアクセスする実装でも、抽出はdispose前に行われる', () => {
  // dispose()がdataを無効化するモックで、dispose前に抽出済みであることを保証する
  const payload = new Float32Array(8).fill(3);
  const output = makeOutput({ data: payload, disposeInvalidates: true });
  const session = makeSession({ outputs: { y: output } });
  const engine = makeEngine(session, makeSession());
  engine.ort = { Tensor: MockTensor };

  return engine.runDet(new Float32Array(12), 4, 2).then((result) => {
    assert.equal(output.disposeCalls, 1);
    assert.ok(result.probMap instanceof Float32Array, 'probMap must be captured before dispose');
    assert.equal(result.probMap.length, 8);
    assert.equal(result.probMap[0], 3);
  });
});

// ---- createSession のフォールバック ----

function makeOrt({ webgpuFails = false } = {}) {
  const attempts = [];
  return {
    attempts,
    InferenceSession: {
      create: async (_model, options) => {
        attempts.push(options.executionProviders[0]);
        if (webgpuFails && options.executionProviders.includes('webgpu')) {
          throw new Error('webgpu unavailable');
        }
        return { marker: options.executionProviders[0] };
      },
    },
  };
}

test('createSession: WebGPU成功時はwebgpuを返す', async () => {
  const ort = makeOrt({ webgpuFails: false });
  const { backend } = await createSession(ort, {}, true);
  assert.equal(backend, 'webgpu');
  assert.deepEqual(ort.attempts, ['webgpu']);
});

test('createSession: WebGPU失敗時はwasmへフォールバックする', async () => {
  const ort = makeOrt({ webgpuFails: true });
  const { backend } = await createSession(ort, {}, true);
  assert.equal(backend, 'wasm');
  assert.deepEqual(ort.attempts, ['webgpu', 'wasm']);
});

test('createSession: preferWebgpu=falseならwasmのみを試す', async () => {
  const ort = makeOrt({ webgpuFails: false });
  const { backend } = await createSession(ort, {}, false);
  assert.equal(backend, 'wasm');
  assert.deepEqual(ort.attempts, ['wasm']);
});

// ---- backend表示ラベル ----

test('formatBackendLabel: 両方webgpuならGPU説明を表示', () => {
  assert.equal(formatBackendLabel({ det: 'webgpu', rec: 'webgpu' }, 'GPU: WebGPU / nvidia'), 'GPU: WebGPU / nvidia');
  assert.equal(formatBackendLabel({ det: 'webgpu', rec: 'webgpu' }, null), 'GPU: WebGPU');
});

test('formatBackendLabel: 両方wasmならCPU fallbackを表示', () => {
  assert.equal(
    formatBackendLabel({ det: 'wasm', rec: 'wasm' }, 'GPU: WebGPU / nvidia'),
    'CPU fallback (WebGPU unavailable / WASM)'
  );
});

test('formatBackendLabel: 混在時はMixed表示', () => {
  assert.equal(formatBackendLabel({ det: 'webgpu', rec: 'wasm' }, 'GPU: x'), 'Mixed: det=WebGPU / rec=WASM');
  assert.equal(formatBackendLabel({ det: 'wasm', rec: 'webgpu' }, 'GPU: x'), 'Mixed: det=WASM / rec=WebGPU');
});
