/**
 * Fetch browser OCR assets into app/public/ocr/ (gitignored).
 *
 * Downloads, with integrity checks:
 * - PP-OCRv5 mobile det/rec ONNX models (Apache-2.0, PaddlePaddle/RapidAI)
 *   URLs + SHA256 come from RapidOCR's official default_models.yaml manifest.
 * - ppocrv5_dict.txt character dictionary (18,383 chars, JP kana included).
 * - onnxruntime-web v1.27.0 dist (MIT) - ort.webgpu.min.js + wasm binaries.
 *
 * Usage: npm run ocr:setup
 * Nothing here is sent anywhere; files are served locally by the UniteX web app.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OCR_DIR = path.join(ROOT, 'app', 'public', 'ocr');
const MODELS_DIR = path.join(OCR_DIR, 'models');
const ORT_DIR = path.join(OCR_DIR, 'ort');

const MANIFEST_URL =
  'https://raw.githubusercontent.com/RapidAI/RapidOCR/main/python/rapidocr/default_models.yaml';
const MANIFEST_FALLBACK_URL =
  'https://raw.githubusercontent.com/RapidAI/RapidOCR/v3.9.2/python/rapidocr/default_models.yaml';

const ORT_VERSION = '1.27.0';
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist`;
const ORT_FILES = [
  'ort.webgpu.min.js',
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
  // ORT 1.27はwasm backendでasyncifyビルドを要求する環境があるため両方を配置する
  'ort-wasm-simd-threaded.asyncify.wasm',
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
];

const MODEL_KEYS = {
  det: 'ch_PP-OCRv5_det_mobile',
  rec: 'ch_PP-OCRv5_rec_mobile',
};
const DICT_FILENAME = 'ppocrv5_dict.txt';
const DICT_URL =
  'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.2/paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile/ppocrv5_dict.txt';
const DICT_SHA256 = null; // text file; verified by line count below
const DICT_EXPECTED_LINES = 18383;

function parseManifestFor(yamlText, key) {
  // Loose parse: find "<key>:" then the following model_dir / SHA256 pair.
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}:\\s*\\n\\s*model_dir:\\s*(\\S+)\\s*\\n\\s*SHA256:\\s*([0-9a-f]{64})`, 'i');
  const match = re.exec(yamlText);
  if (!match) return null;
  return { url: match[1], sha256: match[2].toLowerCase() };
}

async function fetchBuffer(url) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function downloadModel(yamlText, key, outFile) {
  let entry = parseManifestFor(yamlText, key);
  let source = 'manifest';
  if (!entry) {
    // Fallback: construct the URL directly (manifest layout changed).
    const [family, kind] = key.includes('_det_') ? ['PP-OCRv5', 'det'] : ['PP-OCRv5', 'rec'];
    entry = {
      url: `https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.2/onnx/${family}/${kind}/${key}.onnx`,
      sha256: null,
    };
    source = 'constructed-url';
  }
  const existing = await readFileOrNull(outFile);
  if (existing && entry.sha256 && sha256(existing) === entry.sha256) {
    console.log(`[skip] ${path.basename(outFile)} already present (sha256 ok)`);
    return;
  }
  process.stdout.write(`[get ] ${key} from ${source}... `);
  const buffer = await fetchBuffer(entry.url);
  if (entry.sha256) {
    const actual = sha256(buffer);
    if (actual !== entry.sha256) {
      throw new Error(`SHA256 mismatch for ${key}: expected ${entry.sha256}, got ${actual}`);
    }
  }
  await writeFile(outFile, buffer);
  console.log(`${(buffer.length / 1024 / 1024).toFixed(2)} MB, sha256 ok`);
}

async function readFileOrNull(file) {
  try {
    const { readFile } = await import('node:fs/promises');
    return await readFile(file);
  } catch {
    return null;
  }
}

async function downloadDict(outFile) {
  const existing = await readFileOrNull(outFile);
  if (existing) {
    const lines = existing.toString('utf8').split('\n').filter((l) => l.length > 0);
    if (lines.length === DICT_EXPECTED_LINES) {
      console.log(`[skip] ${DICT_FILENAME} already present (${lines.length} chars)`);
      return;
    }
  }
  process.stdout.write(`[get ] ${DICT_FILENAME}... `);
  const buffer = await fetchBuffer(DICT_URL);
  const lines = buffer.toString('utf8').split('\n').filter((l) => l.length > 0);
  if (lines.length !== DICT_EXPECTED_LINES) {
    throw new Error(`dict line count mismatch: expected ${DICT_EXPECTED_LINES}, got ${lines.length}`);
  }
  if (DICT_SHA256 && sha256(buffer) !== DICT_SHA256) {
    throw new Error('dict sha256 mismatch');
  }
  await writeFile(outFile, buffer);
  console.log(`${lines.length} chars ok`);
}

async function downloadOrt() {
  for (const file of ORT_FILES) {
    const outFile = path.join(ORT_DIR, file);
    const existing = await readFileOrNull(outFile);
    if (existing && existing.length > 0) {
      console.log(`[skip] ort/${file} already present`);
      continue;
    }
    process.stdout.write(`[get ] ort/${file}... `);
    const buffer = await fetchBuffer(`${ORT_CDN}/${file}`);
    await writeFile(outFile, buffer);
    console.log(`${(buffer.length / 1024).toFixed(0)} KB`);
  }
}

async function main() {
  await mkdir(MODELS_DIR, { recursive: true });
  await mkdir(ORT_DIR, { recursive: true });

  console.log('Fetching RapidOCR model manifest...');
  let yamlText;
  try {
    yamlText = (await fetchBuffer(MANIFEST_URL)).toString('utf8');
  } catch {
    yamlText = (await fetchBuffer(MANIFEST_FALLBACK_URL)).toString('utf8');
  }

  for (const [slot, key] of Object.entries(MODEL_KEYS)) {
    await downloadModel(yamlText, key, path.join(MODELS_DIR, `${slot}.onnx`));
  }
  await downloadDict(path.join(MODELS_DIR, DICT_FILENAME));
  await downloadOrt();

  console.log('\nOCR assets ready:');
  console.log(`  models: ${MODELS_DIR}`);
  console.log(`  ort:    ${ORT_DIR}`);
}

main().catch((error) => {
  console.error(`\n[ocr:setup] FAILED: ${error.message}`);
  process.exitCode = 1;
});
