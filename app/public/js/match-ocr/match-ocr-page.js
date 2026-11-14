import { createEngine } from '../ocr/engine.js';
import { computeMatchFingerprint } from './fingerprint.js';
import {
  mergeMatchObservations,
  MATCH_SCREEN_TYPES,
  UNITE_API_SCREEN_TYPE,
} from './layout.js';
import { readMatchImage } from './reader.js';

(() => {
  const $ = (selector) => document.querySelector(selector);
  const dropzone = $('#match-dropzone');
  const fileInput = $('#match-file-input');
  const engineStatus = $('#match-ocr-engine-status');
  const progressEl = $('#match-ocr-progress');
  const errorsEl = $('#match-ocr-errors');
  const editor = $('#match-editor');
  const tableEl = $('#match-player-table');
  const mergeMessagesEl = $('#match-merge-messages');
  const winnerEl = $('#match-winner');
  const leftScoreEl = $('#match-left-score');
  const rightScoreEl = $('#match-right-score');
  const observedAtEl = $('#match-observed-at');
  const duplicateWarningEl = $('#match-duplicate-warning');
  const allowDuplicateRow = $('#match-allow-duplicate-row');
  const allowDuplicateEl = $('#match-allow-duplicate');
  const fingerprintEl = $('#match-fingerprint');
  const confirmedEl = $('#match-confirmed');
  const previewBtn = $('#match-server-preview');
  const saveOnlyBtn = $('#match-save-only');
  const saveRatingBtn = $('#match-save-rating');
  const newMatchBtn = $('#match-new-match');
  const actionStatusEl = $('#match-action-status');
  const ratingPreviewEl = $('#match-rating-preview');

  const state = {
    screens: {},
    observation: null,
    preview: null,
    dirty: true,
    busy: false,
    engine: null,
    enginePromise: null,
  };

  const DETAIL_FIELDS = ['score', 'kos', 'assists', 'performance'];
  const BATTLE_FIELDS = ['damageDealt', 'damageDealtPct', 'damageTaken', 'damageTakenPct', 'healing', 'healingPct'];
  const ALL_FIELDS = ['name', 'pokemon', 'level', ...DETAIL_FIELDS, ...BATTLE_FIELDS];
  const LABELS = {
    name: 'Name', pokemon: 'Pokémon (manual)', level: 'Lv', score: 'Score', kos: 'KO', assists: 'Assist', performance: 'Performance',
    damageDealt: 'Dealt', damageDealtPct: 'Dealt %', damageTaken: 'Taken', damageTakenPct: 'Taken %',
    healing: 'Healing', healingPct: 'Healing %',
  };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[character]));
  }

  function textValue(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  /** ISO string -> datetime-local value (local time). Null when unparseable. */
  function isoToLocalInput(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  /** datetime-local value -> ISO string. Null when empty/invalid. */
  function localInputToIso(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  function renderDuplicateWarning(candidates) {
    const list = Array.isArray(candidates) ? candidates : [];
    if (!list.length) {
      duplicateWarningEl.textContent = '';
      duplicateWarningEl.classList.add('hidden');
      allowDuplicateRow.classList.add('hidden');
      if (allowDuplicateEl) allowDuplicateEl.checked = false;
      return;
    }
    const ids = list.map((c) => `#${c.matchId}`).join(', ');
    duplicateWarningEl.textContent = `同一試合の可能性: ${ids} (同ロスター・同スコア)。別試合であることを確認してチェックを入れてください。`;
    duplicateWarningEl.classList.remove('hidden');
    allowDuplicateRow.classList.remove('hidden');
  }

  function confidenceBadge(row, field) {
    const confidence = Number(row.confidence?.[field]);
    if (!Number.isFinite(confidence)) return '';
    const level = confidence >= 0.8 ? 'high' : confidence >= 0.55 ? 'medium' : 'low';
    return `<span class="conf-badge conf-${level}">${Math.round(confidence * 100)}%</span>`;
  }

  function setError(message) {
    if (!message) {
      errorsEl.textContent = '';
      errorsEl.classList.add('hidden');
      return;
    }
    errorsEl.textContent = message;
    errorsEl.classList.remove('hidden');
  }

  function appendProgress(message) {
    progressEl.textContent = message;
  }

  function renderScreenStatus() {
    for (const type of [...MATCH_SCREEN_TYPES, UNITE_API_SCREEN_TYPE]) {
      const element = $(`#match-screen-${type}`);
      if (!element) continue;
      const entry = state.screens[type];
      element.classList.toggle('ok', Boolean(entry));
      element.classList.toggle('error', entry?.error != null);
      const label = type === 'detail' ? 'Detail' : type === 'battle-data' ? 'Battle Data' : 'UniteAPI';
      const score = type === UNITE_API_SCREEN_TYPE
        ? entry?.result.tabScores?.uniteApi
        : entry?.result.tabScores?.[type === 'detail' ? 'detail' : 'battleData'];
      const text = entry?.error
        ? `✗ ${entry.error}`
        : entry
          ? `✓ ${escapeHtml(entry.result.fileName ?? 'image')}${Number.isFinite(score) ? ` (${Math.round(score * 100)}%)` : ''}`
          : '未読み込み';
      element.innerHTML = `<strong>${label}</strong><span>${text}</span>`;
    }
  }

  function fieldInput(row, field) {
    const numeric = field !== 'name' && field !== 'pokemon';
    return `<label class="match-field ${numeric ? 'match-field-numeric' : ''}">
      <span>${LABELS[field]}</span><input data-field="${field}" value="${escapeHtml(textValue(row[field]))}"${numeric ? ' inputmode="decimal"' : ''}>${confidenceBadge(row, field)}
    </label>`;
  }

  function candidateOptions(row, candidates) {
    const options = ['<option value="">未選択</option>'];
    const known = new Set();
    for (const candidate of candidates ?? []) {
      if (!candidate?.playerId || known.has(candidate.playerId)) continue;
      known.add(candidate.playerId);
      const selected = Number(row.playerId) === Number(candidate.playerId) ? ' selected' : '';
      const types = candidate.matchTypes?.length ? ` / ${candidate.matchTypes.join(',')}` : '';
      options.push(`<option value="${escapeHtml(candidate.playerId)}"${selected}>${escapeHtml(candidate.uniteName)} (ID:${escapeHtml(candidate.playerId)}${escapeHtml(types)})</option>`);
    }
    if (row.playerId && !known.has(Number(row.playerId)) && !known.has(String(row.playerId))) {
      options.push(`<option value="${escapeHtml(row.playerId)}" selected>選択済み player ID:${escapeHtml(row.playerId)}</option>`);
    }
    return options.join('');
  }

  function renderRows() {
    if (!state.observation) {
      tableEl.innerHTML = '';
      return;
    }
    const candidatesByPosition = new Map(
      (state.preview?.players ?? []).map((row) => [`${row.side}:${row.slot}`, row.candidates ?? []])
    );
    const rows = state.observation.players ?? [];
    tableEl.innerHTML = `
      <table class="table match-import-table">
        <thead><tr><th>Side / Slot</th><th>Name</th><th>Pokémon (manual)</th><th>Player mapping</th><th>Lv</th><th colspan="4">Detail</th><th colspan="6">Battle Data</th></tr>
          <tr><th></th><th></th><th></th><th></th><th></th><th>Score</th><th>KO</th><th>Assist</th><th>Performance</th><th>Dealt</th><th>Dealt %</th><th>Taken</th><th>Taken %</th><th>Healing</th><th>Healing %</th></tr></thead>
        <tbody>${rows.map((row) => {
          const position = `${row.side}:${row.slot}`;
          const candidates = candidatesByPosition.get(position) ?? [];
          return `<tr data-position="${escapeHtml(position)}">
            <td>${row.side === 'left' ? '左 / WIN候補' : '右'} #${escapeHtml(row.slot)}</td>
            <td>${fieldInput(row, 'name')}</td>
            <td>${fieldInput(row, 'pokemon')}</td>
            <td><select data-field="playerId">${candidateOptions(row, candidates)}</select></td>
            <td>${fieldInput(row, 'level')}</td>
            ${DETAIL_FIELDS.map((field) => `<td>${fieldInput(row, field)}</td>`).join('')}
            ${BATTLE_FIELDS.map((field) => `<td>${fieldInput(row, field)}</td>`).join('')}
          </tr>`;
        }).join('')}</tbody>
      </table>`;
    for (const input of tableEl.querySelectorAll('[data-field]')) {
      input.addEventListener('input', () => {
        state.dirty = true;
        state.preview = null;
        renderRatingPreview();
        updateButtons();
      });
      input.addEventListener('change', () => {
        state.dirty = true;
        state.preview = null;
        renderRatingPreview();
        updateButtons();
      });
    }
  }

  function collectPayload() {
    if (!state.observation) return null;
    const players = [...tableEl.querySelectorAll('tbody tr')].map((tr) => {
      const original = state.observation.players.find((row) => `${row.side}:${row.slot}` === tr.dataset.position) ?? {};
      const row = { side: original.side, slot: original.slot };
      for (const field of ALL_FIELDS) {
        const input = tr.querySelector(`[data-field="${field}"]`);
        if (input) row[field] = input.value;
      }
      const mapping = tr.querySelector('[data-field="playerId"]');
      row.playerId = mapping?.value ? Number(mapping.value) : null;
      return row;
    });
    return {
      sourceFingerprint: state.observation.sourceFingerprint,
      source: 'ocr',
      observedAt: localInputToIso(observedAtEl.value) ?? state.observation.observedAt,
      winner: winnerEl.value || null,
      teamScores: { left: leftScoreEl.value, right: rightScoreEl.value },
      confirmed: confirmedEl.checked,
      allowLogicalDuplicate: Boolean(allowDuplicateEl?.checked) && !allowDuplicateRow.classList.contains('hidden'),
      players,
      rawObservation: state.observation.rawObservation,
    };
  }

  function renderMergeMessages() {
    if (!state.observation) {
      mergeMessagesEl.innerHTML = '';
      return;
    }
    const messages = [];
    for (const conflict of state.observation.conflicts ?? []) {
      messages.push(`<span class="badge warn">名前不一致 ${escapeHtml(conflict.field)}: ${escapeHtml(conflict.detail)} / ${escapeHtml(conflict.battle)}</span>`);
    }
    if (!state.observation.winner) messages.push('<span class="badge error">Winnerを確認してください</span>');
    else {
      const leftNumber = Number(String(state.observation.teamScores?.left ?? '').replace(/[,\s]/g, ''));
      const rightNumber = Number(String(state.observation.teamScores?.right ?? '').replace(/[,\s]/g, ''));
      if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) {
        if (leftNumber === rightNumber) {
          messages.push('<span class="badge error">同点は登録できません。スコアを確認してください</span>');
        } else if (state.observation.winner === 'left' && leftNumber < rightNumber) {
          messages.push('<span class="badge error">Winner=左なのに右スコアが高いです</span>');
        } else if (state.observation.winner === 'right' && rightNumber < leftNumber) {
          messages.push('<span class="badge error">Winner=右なのに左スコアが高いです</span>');
        }
      }
    }
    mergeMessagesEl.innerHTML = messages.join(' ');
  }

  function renderRatingPreview() {
    if (!state.preview?.ok) {
      ratingPreviewEl.innerHTML = state.preview && !state.preview.ok
        ? '<p class="hint">Server validationを通過していないためRating previewは表示できません。</p>'
        : '<p class="hint">Server Preview後にRating変化を表示します。</p>';
      return;
    }
    const changes = state.preview.rating?.changes ?? [];
    if (!changes.length) {
      ratingPreviewEl.innerHTML = '<p class="hint">10人のplayer mappingが揃うとRating previewを表示します。</p>';
      return;
    }
    ratingPreviewEl.innerHTML = `
      <h3>Rating preview（保存前）</h3>
      <div class="preview-scroll"><table class="table"><thead><tr><th>Player</th><th>Before μ/σ</th><th>After μ/σ</th><th>Δμ</th><th>Games</th></tr></thead><tbody>
      ${changes.map((change) => `<tr><td>${escapeHtml(change.name ?? change.playerId)}</td><td>${Number(change.before.mu).toFixed(2)} / ${Number(change.before.sigma).toFixed(2)}</td><td>${Number(change.after.mu).toFixed(2)} / ${Number(change.after.sigma).toFixed(2)}</td><td>${Number(change.delta.mu).toFixed(3)}</td><td>${escapeHtml(change.after.games)}</td></tr>`).join('')}
      </tbody></table></div>`;
  }

  function renderEditor() {
    const visible = Boolean(state.observation);
    editor.classList.toggle('hidden', !visible);
    if (!visible) {
      tableEl.innerHTML = '';
      mergeMessagesEl.innerHTML = '';
      ratingPreviewEl.innerHTML = '';
      winnerEl.value = '';
      leftScoreEl.value = '';
      rightScoreEl.value = '';
      observedAtEl.value = '';
      renderDuplicateWarning([]);
      fingerprintEl.textContent = '';
      confirmedEl.checked = false;
      return;
    }
    winnerEl.value = state.observation.winner ?? '';
    leftScoreEl.value = textValue(state.observation.teamScores?.left);
    rightScoreEl.value = textValue(state.observation.teamScores?.right);
    observedAtEl.value = isoToLocalInput(state.observation.observedAt);
    fingerprintEl.textContent = state.observation.sourceFingerprint ? `fingerprint: ${state.observation.sourceFingerprint}` : '';
    renderMergeMessages();
    renderRows();
    renderRatingPreview();
    updateButtons();
  }

  /** Mapping completeness is read from the DOM (single source of truth). */
  function domMappingsComplete() {
    const rows = [...tableEl.querySelectorAll('tbody tr')];
    if (rows.length !== 10) return false;
    return rows.every((tr) => {
      const select = tr.querySelector('[data-field="playerId"]');
      const value = Number(select?.value);
      return Number.isInteger(value) && value > 0;
    });
  }

  function updateButtons() {
    const previewOk = Boolean(state.preview?.ok) && !state.dirty;
    previewBtn.disabled = state.busy || !state.observation;
    saveOnlyBtn.disabled = state.busy || !previewOk;
    saveRatingBtn.disabled = state.busy || !previewOk || !confirmedEl.checked || !domMappingsComplete();
    newMatchBtn.disabled = state.busy;
  }

  function resetMatch() {
    if (state.busy) return false;
    state.screens = {};
    state.observation = null;
    state.preview = null;
    state.dirty = true;
    fileInput.value = '';
    setError('');
    appendProgress('');
    actionStatusEl.textContent = '';
    renderScreenStatus();
    renderEditor();
    updateButtons();
    return true;
  }

  function markDirty() {
    state.dirty = true;
    state.preview = null;
    renderDuplicateWarning([]);
    updateButtons();
    renderRatingPreview();
  }

  async function postJson(url, payload) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    if (!response.ok) {
      const message = body.errors?.map((item) => item.message).join(' / ') ?? body.error ?? `HTTP ${response.status}`;
      const error = new Error(message);
      error.body = body;
      throw error;
    }
    return body;
  }

  async function requestPreview() {
    const payload = collectPayload();
    if (!payload) return null;
    actionStatusEl.textContent = 'Server validation中...';
    try {
      const result = await postJson('/api/matches/preview', payload);
      state.preview = result;
      state.dirty = false;
      // Keep edited raw values (including the manual Pokémon field) in the
      // editable observation when the table is rendered again for candidates.
      for (const row of payload.players ?? []) {
        const target = state.observation.players.find((item) => item.side === row.side && item.slot === row.slot);
        if (target) Object.assign(target, row);
      }
      // Exact-one candidates are resolved by the server.  Reflect that ID in
      // the editable state, but keep ambiguous candidates unselected.
      for (const row of result.players ?? []) {
        const target = state.observation.players.find((item) => item.side === row.side && item.slot === row.slot);
        if (target && row.playerId != null) target.playerId = row.playerId;
      }
      if (result.ok) {
        actionStatusEl.textContent = 'Server validation OK';
        setError('');
      } else {
        actionStatusEl.textContent = '修正が必要です';
        setError((result.errors ?? []).map((item) => `${item.field}: ${item.message}`).join(' / '));
      }
      renderDuplicateWarning(result.duplicateCandidates);
      renderRows();
      renderRatingPreview();
      updateButtons();
      return result;
    } catch (error) {
      state.preview = null;
      state.dirty = true;
      actionStatusEl.textContent = 'Preview failed';
      setError(error.message);
      updateButtons();
      return null;
    }
  }

  async function save(applyRating) {
    if (!state.preview || state.dirty) {
      const preview = await requestPreview();
      if (!preview?.ok) return;
    }
    const payload = collectPayload();
    payload.applyRating = applyRating;
    if (applyRating && !confirmedEl.checked) {
      setError('Rating更新には人間確認チェックが必要です');
      return;
    }
    state.busy = true;
    updateButtons();
    actionStatusEl.textContent = applyRating ? '保存 + Rating更新中...' : '保存中...';
    try {
      const result = await postJson('/api/matches/import', payload);
      actionStatusEl.innerHTML = `保存完了: <a href="/matches/${escapeHtml(result.match.id)}">Match #${escapeHtml(result.match.id)}</a>${result.rated ? ' / Rating更新済み' : ' / 保存のみ'}`;
      setError('');
      state.preview = null;
      state.dirty = true;
      renderRatingPreview();
    } catch (error) {
      actionStatusEl.textContent = '保存に失敗しました';
      setError(error.message);
      if (Array.isArray(error.body?.duplicateCandidates) && error.body.duplicateCandidates.length > 0) {
        renderDuplicateWarning(error.body.duplicateCandidates);
      }
    } finally {
      state.busy = false;
      updateButtons();
    }
  }

  async function ensureEngine() {
    if (state.engine) return state.engine;
    if (!state.enginePromise) {
      engineStatus.textContent = 'OCR Engine: 初期化中...';
      state.enginePromise = createEngine((message) => {
        engineStatus.textContent = `OCR Engine: ${message}`;
      }).then((engine) => {
        state.engine = engine;
        engineStatus.textContent = `OCR Engine: ${engine.backendLabel}`;
        engineStatus.classList.add('engine-ready');
        return engine;
      }).catch((error) => {
        state.enginePromise = null;
        engineStatus.textContent = `OCR Engine: 初期化失敗 (${error.message})`;
        engineStatus.classList.add('engine-error');
        throw error;
      });
    }
    return state.enginePromise;
  }

  async function processFile(file) {
    if (!file || !/^image\//.test(file.type ?? '')) {
      setError('画像ファイルを指定してください');
      return;
    }
    const engine = await ensureEngine();
    appendProgress(`${file.name ?? 'image'} を判定中...`);
    const result = await readMatchImage(file, engine, {
      onProgress: ({ message, done, total }) => appendProgress(`${message} (${done}/${total})`),
    });
    if (result.screenType === UNITE_API_SCREEN_TYPE) {
      if (Object.keys(state.screens).length > 0) {
        const existingType = Object.keys(state.screens)[0];
        state.screens[existingType].error = 'UniteAPIと公式結果画面は同時に読み込めません';
        state.observation = null;
        state.preview = null;
        state.dirty = true;
        renderScreenStatus();
        renderEditor();
        setError('UniteAPIは単一画像で読み込むため、Detail/Battle Dataを先にリセットしてください');
        return;
      }
      state.screens[UNITE_API_SCREEN_TYPE] = { file, result };
      state.observation = {
        ...result,
        sourceFingerprint: await computeMatchFingerprint(state.screens),
      };
      state.preview = null;
      state.dirty = true;
      renderScreenStatus();
      renderEditor();
      setError('');
      appendProgress('UniteAPI Match Detailsの読み取りが完了しました。値とmappingを確認してください。');
      return;
    }
    if (state.screens[UNITE_API_SCREEN_TYPE]) {
      state.screens[UNITE_API_SCREEN_TYPE].error = 'UniteAPIと公式結果画面は同時に読み込めません';
      state.observation = null;
      state.preview = null;
      state.dirty = true;
      renderScreenStatus();
      renderEditor();
      setError('公式Detail/Battle DataはUniteAPIと同時に使えません。新しい試合でリセットしてください');
      return;
    }
    if (state.screens[result.screenType]) {
      state.screens[result.screenType].error = '同じ画面種別が2枚あります';
      // Do not leave an already merged pair actionable after a duplicate is
      // rejected.  The user must provide one Detail and one Battle Data
      // screen and run a fresh server preview before anything can be saved.
      state.observation = null;
      state.preview = null;
      state.dirty = true;
      renderScreenStatus();
      renderEditor();
      setError(`${result.screenType} を2枚読み込みました。DetailとBattle Dataを1枚ずつ指定してください`);
      return;
    }
    state.screens[result.screenType] = { file, result };
    renderScreenStatus();
    setError('');
    if (MATCH_SCREEN_TYPES.every((type) => state.screens[type])) {
      const merged = mergeMatchObservations(Object.fromEntries(
        MATCH_SCREEN_TYPES.map((type) => [type, state.screens[type].result])
      ));
      merged.sourceFingerprint = await computeMatchFingerprint(state.screens);
      state.observation = merged;
      state.preview = null;
      state.dirty = true;
      renderEditor();
      appendProgress('2画面の統合が完了しました。値とmappingを確認してください。');
    }
  }

  async function processFiles(files) {
    if (state.busy) return;
    state.busy = true;
    updateButtons();
    try {
      // Deliberately await each file: the OCR engine and preprocess module
      // share work canvases and must never process two images concurrently.
      for (const file of files) await processFile(file);
    } catch (error) {
      setError(error.message);
      appendProgress(`OCR failed: ${error.message}`);
    } finally {
      state.busy = false;
      updateButtons();
    }
  }

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') fileInput.click();
  });
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragover');
    void processFiles([...event.dataTransfer.files]);
  });
  fileInput.addEventListener('change', () => {
    void processFiles([...fileInput.files]);
    fileInput.value = '';
  });
  newMatchBtn.addEventListener('click', resetMatch);

  for (const element of [winnerEl, leftScoreEl, rightScoreEl, observedAtEl]) {
    if (element) element.addEventListener('input', markDirty);
  }
  confirmedEl.addEventListener('change', updateButtons);
  previewBtn.addEventListener('click', () => void requestPreview());
  saveOnlyBtn.addEventListener('click', () => void save(false));
  saveRatingBtn.addEventListener('click', () => void save(true));

  window.__unitexMatchOcr = {
    getState: () => ({
      dirty: state.dirty,
      busy: state.busy,
      screens: Object.fromEntries(Object.entries(state.screens).map(([type, entry]) => [type, {
        fileName: entry.result.fileName,
        tabScores: entry.result.tabScores,
        rawObservation: entry.result.rawObservation,
      }])),
      observation: state.observation,
      preview: state.preview,
    }),
    processFiles,
    reset: resetMatch,
  };
  renderScreenStatus();
  updateButtons();
})();
