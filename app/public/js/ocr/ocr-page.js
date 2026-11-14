/**
 * スクリーンショットOCRタブのUI制御。
 *
 * - ドラッグ&ドロップ / ファイル選択 / Ctrl+V 貼り付けでスクリーンショットを受け取る
 * - 画像はブラウザ内でのみ処理され、サーバーへ送信されない
 * - 結果はconfidence色分け付きで表示し、クリックで元画像上のROIをハイライト
 * - 「プレビューへ反映」で既存のPlayer Importプレビュー(サーバー側 core/validation.js)
 *   にエントリを渡す。OCR完了後の自動登録は行わない(必ず人間が確認)
 */

import { createEngine } from './engine.js';
import { runOcrPipeline } from './pipeline.js';
import { DebugOverlay, exportDebugJson } from './debug-overlay.js';
import { levelFor, SEMANTIC_CONFLICT_IDS, flagConflicts } from './confidence.js';
import { filterSnapshotMatchHistory } from './normalizer.js';

(() => {
  const dropzone = document.getElementById('ocr-dropzone');
  const fileInput = document.getElementById('ocr-file-input');
  const engineStatus = document.getElementById('ocr-engine-status');
  const progressEl = document.getElementById('ocr-progress');
  const resultsEl = document.getElementById('ocr-results');
  const canvas = document.getElementById('ocr-overlay-canvas');
  const debugToggle = document.getElementById('ocr-debug-toggle');
  const debugPanel = document.getElementById('ocr-debug-panel');
  const exportDebugBtn = document.getElementById('ocr-export-debug');
  const sendPreviewBtn = document.getElementById('ocr-send-preview');
  const lowConfidenceBtn = document.getElementById('ocr-review-low');
  const ocrTab = document.getElementById('tab-ocr');
  const ocrSection = document.getElementById('ocr-section');

  const overlay = new DebugOverlay(canvas);
  window.__unitexOcrOverlay = overlay; // debug/テスト用フック(ImageBitmap解放の検証に使用)

  let engine = null;
  let enginePromise = null;
  let running = false;
  /** @type {{ ocrResult: Object, normalized: Object }|null} */
  let lastRun = null;
  /** ユーザーが編集可能な登録対象エントリ */
  let editableEntry = {};
  /** プレビュー〜登録まで運搬する補助データ(seasonPokemon/matchHistory)。OCR成功時のみ設定。fingerprintはクライアントSHA-256未実装のため未送付。 */
  let supplementalMeta = null;

  // ---- タブ ----
  const TABS = [
    { id: 'tab-manual', section: 'manual-section' },
    { id: 'tab-ocr', section: 'ocr-section' },
  ];

  function activateTab(tabId) {
    for (const tab of TABS) {
      const button = document.getElementById(tab.id);
      const section = document.getElementById(tab.section);
      if (!button || !section) continue;
      const active = tab.id === tabId;
      button.classList.toggle('active', active);
      section.classList.toggle('hidden', !active);
    }
    if (tabId === 'tab-ocr') void ensureEngine();
  }

  for (const tab of TABS) {
    const button = document.getElementById(tab.id);
    if (button) button.addEventListener('click', () => activateTab(tab.id));
  }

  // ---- エンジン ----
  async function ensureEngine() {
    if (engine) return engine;
    if (!enginePromise) {
      engineStatus.textContent = 'OCR Engine: 初期化中...';
      enginePromise = createEngine((status) => {
        engineStatus.textContent = `OCR Engine: ${status}`;
      })
        .then((created) => {
          engine = created;
          engineStatus.textContent = `OCR Engine: ${created.backendLabel}`;
          engineStatus.classList.add('engine-ready');
          window.__unitexOcrEngine = created; // debug/テスト用フック(実backendの確認に使用)
          return created;
        })
        .catch((error) => {
          engineStatus.textContent = `OCR Engine: 初期化失敗 (${error.message})`;
          engineStatus.classList.add('engine-error');
          enginePromise = null;
          throw error;
        });
    }
    return enginePromise;
  }

  // ---- ファイル受付 ----
  function acceptFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type ?? '')) {
      addLog('error', '画像ファイルを指定してください');
      return;
    }
    void runOcr(file);
  }

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragover');
    acceptFile(event.dataTransfer?.files?.[0]);
  });
  fileInput.addEventListener('change', () => {
    acceptFile(fileInput.files?.[0]);
    fileInput.value = '';
  });
  document.addEventListener('paste', (event) => {
    if (ocrSection.classList.contains('hidden')) return;
    const item = [...(event.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'));
    if (item) acceptFile(item.getAsFile());
  });

  // ---- 進捗 ----
  function addLog(kind, message) {
    const line = document.createElement('div');
    line.className = `ocr-log ocr-log-${kind}`;
    line.textContent = message;
    progressEl.appendChild(line);
    progressEl.scrollTop = progressEl.scrollHeight;
  }

  function setProgress(stage, message, extra = {}) {
    let line = progressEl.querySelector(`[data-stage="${stage}"]`);
    if (!line) {
      line = document.createElement('div');
      line.className = 'ocr-log';
      line.dataset.stage = stage;
      progressEl.appendChild(line);
    }
    const counter = extra.total ? ` (${extra.done}/${extra.total})` : '';
    line.textContent = `${message}${counter}`;
    progressEl.scrollTop = progressEl.scrollHeight;
  }

  // ---- OCR実行 ----
  async function runOcr(file) {
    if (running) return;
    running = true;
    sendPreviewBtn.disabled = true;
    lowConfidenceBtn.disabled = true;
    progressEl.innerHTML = '';
    resultsEl.innerHTML = '<p class="hint">OCRを実行中...</p>';
    try {
      const activeEngine = await ensureEngine();
      await overlay.setImage(file);
      const started = performance.now();
      const { ocrResult, normalized, screenSupported, anchorScore } = await runOcrPipeline(file, activeEngine, {
        onProgress: ({ stage, message, done, total }) => setProgress(stage, message, { done, total }),
      });
      const wallMs = performance.now() - started;
      window.__unitexOcrLastResult = { ocrResult, normalized, wallMs };

      if (!screenSupported) {
        resultsEl.innerHTML = `
          <div class="ocr-unsupported">
            <p>対応しているプロフィール画面を検出できません。</p>
            <p class="hint">UniteAPIのプロフィールページ(Season表示)のスクリーンショットか確認してください。</p>
          </div>`;
        addLog('error', `画面判定スコア ${anchorScore.score.toFixed(2)} (${anchorScore.matched}/${anchorScore.total} アンカー一致)`);
        return;
      }

      lastRun = { ocrResult, normalized };
      editableEntry = { ...(normalized?.entry ?? {}) };
      // 永続化ゲート: rowConfidenceが閾値未満(または未確定)の履歴行は
      // スナップショット保存対象から除外する。表示(normalized.matchHistory)は
      // 全行のまま維持。rowConfidenceはpipelineが動的/固定フォールバック両経路で設定する。
      supplementalMeta = {
        seasonPokemon: normalized?.seasonPokemon ?? [],
        matchHistory: filterSnapshotMatchHistory(normalized?.matchHistory ?? []),
      };
      renderResults();
      sendPreviewBtn.disabled = !editableEntry.name;
      lowConfidenceBtn.disabled = false;
      addLog('ok', `OCR完了 ${(wallMs / 1000).toFixed(2)}s (推論 backend: ${activeEngine.backendLabel})`);
    } catch (error) {
      console.error(error);
      resultsEl.innerHTML = `<div class="ocr-unsupported"><p>OCRに失敗しました: ${escapeHtml(error.message)}</p>
        <p class="hint">手入力タブから登録できます。</p></div>`;
      addLog('error', error.message);
    } finally {
      running = false;
    }
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  // ---- 結果描画 ----
  function confidenceBadge(field) {
    if (!field) return '';
    const level = levelFor(field.confidence);
    const pct = Math.round(field.confidence * 100);
    return `<span class="conf-badge conf-${level}" data-region="${escapeHtml(field.regionKey)}">${pct}%</span>`;
  }

  /**
   * 汎用行の表示値ガード。object を String() すると「Streaks [object Object]」のような
   * 回帰が起きるため、スカラー以外(null/undefined/object)は表示しない。
   */
  function scalarDisplay(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'object') return null;
    return String(value);
  }

  function fieldRow({ label, field, inputName = null, info = null, conflict = false, selectOptions = null }) {
    const value = field?.text ?? '';
    const level = field ? levelFor(field.confidence) : 'none';
    const editable = inputName && editableEntry[inputName] !== undefined;
    const rawDisplay = editable ? editableEntry[inputName] : (field?.value ?? value);
    const displayValue = scalarDisplay(rawDisplay);
    const clickAttr = field ? ` data-region="${escapeHtml(field.regionKey)}"` : '';
    const classes = ['ocr-field', `conf-row-${level}`, conflict ? 'conf-conflict' : '']
      .filter(Boolean)
      .join(' ');
    const conflictMark = conflict ? '<span class="conflict-mark" title="クロスバリデーションで不整合">⚠</span>' : '';
    let inputHtml;
    if (editable && selectOptions) {
      const current = editableEntry[inputName];
      inputHtml = `<select class="ocr-value-input" data-entry="${escapeHtml(inputName)}">${selectOptions
        .map((opt) => `<option value="${escapeHtml(opt)}" ${String(current ?? '') === opt ? 'selected' : ''}>${opt === '' ? '-' : escapeHtml(opt)}</option>`)
        .join('')}</select>`;
    } else if (editable) {
      inputHtml = `<input class="ocr-value-input" data-entry="${escapeHtml(inputName)}" value="${escapeHtml(displayValue ?? '')}">`;
    } else {
      inputHtml = `<span class="ocr-value">${escapeHtml(displayValue ?? '-')}</span>`;
    }
    return `
      <div class="${classes}"${clickAttr}>
        <span class="ocr-field-label">${escapeHtml(label)}</span>
        ${inputHtml}
        ${confidenceBadge(field)}
        ${info ? `<span class="hint">${escapeHtml(info)}</span>` : ''}
        ${conflictMark}
      </div>`;
  }

  // ---- クロスバリデーション競合マッピング ----
  // 失敗チェックidから、競合対象の fields キーへ写像する。idはconfidence.jsの
  // crossValidateSummary / crossValidateRank および normalizer.jsの'rank-zone'
  // 警告が発行する文字列と厳密一致させる(prefix比較は行わない)。
  const CONFLICT_FIELDS_BY_ID = Object.freeze({
    'wins+losses≈battles': ['battles', 'wins', 'losses'],
    'winRate≈wins/battles': ['winRate', 'battles'],
    'rank-consistency': ['rank', 'rankClass', 'rankPoints'],
    'rank-zone': ['rank'],
  });

  function computeConflicts(normalized) {
    const { failedIds, conflictIds } = flagConflicts(normalized.crossValidation);
    const conflicted = new Set();
    // 意味上の競合(SEMANTIC_CONFLICT_IDS一致)のみ行の⚠対象とし、
    // それ以外の失敗('mvpRate range'など)はチップ件数のみに反映する。
    for (const id of SEMANTIC_CONFLICT_IDS) {
      if (!conflictIds.includes(id)) continue;
      for (const key of CONFLICT_FIELDS_BY_ID[id] ?? []) conflicted.add(key);
    }
    return { failedCount: failedIds.length, conflicted };
  }

  // 要確認チップの対象となる重要フィールド(低信頼 <0.75 をカウント)。
  const CRITICAL_FIELD_KEYS = ['playerName', 'uid', 'rank', 'rankPoints', 'winRate', 'battles', 'wins', 'losses'];
  const CRITICAL_CONFIDENCE_THRESHOLD = 0.75;

  /** OCRサマリー上部(送信ボタン付近)の「要確認」チップを更新する。 */
  function updateReviewFlag(fields, conflicts) {
    const flagEl = document.getElementById('ocr-review-flag');
    if (!flagEl) return;
    const lowKeys = CRITICAL_FIELD_KEYS.filter((key) => {
      const confidence = fields[key]?.confidence;
      return typeof confidence === 'number' && confidence < CRITICAL_CONFIDENCE_THRESHOLD;
    });
    const needsReview = conflicts.failedCount > 0 || lowKeys.length > 0;
    flagEl.classList.toggle('hidden', !needsReview);
    if (needsReview) {
      const parts = [];
      if (conflicts.failedCount > 0) parts.push(`整合性エラー${conflicts.failedCount}件`);
      if (lowKeys.length > 0) parts.push(`低信頼${lowKeys.length}件`);
      flagEl.textContent = `要確認: ${parts.join(' / ')}`;
    } else {
      flagEl.textContent = '';
    }
  }

  // ---- Rankブロック ----
  const RANK_CLASS_OPTIONS = ['', '5', '4', '3', '2', '1'];

  function formatRankPoints(points) {
    const num = Number(points);
    if (Number.isFinite(num) && String(points).trim() !== '') return num.toLocaleString('en-US');
    return scalarDisplay(points) ?? '-';
  }

  /**
   * Rank表示ブロック。spec例:
   *   Rank / Ultra / Class 5   Rank / Master / 527 MP   Rank / Legend / 3,004 MP
   */
  function rankGroupHtml(fields, profile, conflicted) {
    const rankField = fields.rank ?? null;
    const rankValue = scalarDisplay(rankField?.value ?? rankField?.text) ?? '-';
    const classValue = fields.rankClass?.value ?? profile?.rankClass ?? null;
    const pointsValue = fields.rankPoints?.value ?? profile?.rankPoints ?? null;
    const rankConflict =
      conflicted.has('rank') || conflicted.has('rankClass') || conflicted.has('rankPoints');

    let mainLine = `<span class="rank-line-main">Rank / ${escapeHtml(rankValue)}`;
    if (classValue !== null && classValue !== undefined && classValue !== '') {
      mainLine += ` / Class ${escapeHtml(classValue)}${confidenceBadge(fields.rankClass)}`;
    }
    mainLine += `</span>${confidenceBadge(rankField)}`;
    const lines = [mainLine];
    if (pointsValue !== null && pointsValue !== undefined && pointsValue !== '') {
      lines.push(
        `<span class="rank-line-sub">${escapeHtml(formatRankPoints(pointsValue))} MP${confidenceBadge(fields.rankPoints)}</span>`
      );
    }

    return `
      <section class="ocr-result-group ocr-rank-group">
        <h3>Rank</h3>
        <div class="ocr-rank-block conf-row-${rankField ? levelFor(rankField.confidence) : 'none'}${rankConflict ? ' conf-conflict' : ''}"${rankField ? ` data-region="${escapeHtml(rankField.regionKey)}"` : ''}>
          <span class="ocr-field-label">Rank</span>
          <div class="rank-lines">${lines.map((line) => `<div class="rank-line">${line}</div>`).join('')}</div>
          ${rankConflict ? '<span class="conflict-mark">⚠</span><span class="review-inline">要確認</span>' : ''}
        </div>
        ${fieldRow({
          label: 'Class',
          field: fields.rankClass,
          inputName: 'rank_class',
          selectOptions: RANK_CLASS_OPTIONS,
          conflict: conflicted.has('rankClass'),
        })}
        ${fieldRow({ label: 'Rank Points', field: fields.rankPoints, inputName: 'rank_points', conflict: conflicted.has('rankPoints') })}
      </section>`;
  }

  // ---- Streaks(Current / Loss / Best のスカラー3列) ----
  function streakTripleHtml(fields) {
    const items = [
      { label: 'Current', field: fields.streakCurrent },
      { label: 'Loss', field: fields.streakLoss },
      { label: 'Best', field: fields.streakBest },
    ];
    const cells = items
      .map(({ label, field }) => {
        const level = field ? levelFor(field.confidence) : 'none';
        return `<span class="streak-cell conf-row-${level}">
            <span class="streak-label">${label}</span>
            <span class="streak-value">${escapeHtml(scalarDisplay(field?.value ?? field?.text) ?? '-')}</span>
            ${confidenceBadge(field)}
          </span>`;
      })
      .join('<span class="streak-sep">|</span>');
    return `
      <div class="ocr-field streak-triple">
        <span class="ocr-field-label">Streaks</span>${cells}
      </div>`;
  }

  function renderResults() {
    const { ocrResult, normalized } = lastRun;
    const fields = normalized.fields;
    const profile = normalized.profile;
    const conflicts = computeConflicts(normalized);
    const meta = ocrResult.meta ?? {};

    const crossChecks = normalized.crossValidation
      .map((check) => `<span class="badge ${check.ok ? 'ok' : 'error'}">${check.ok ? '✓' : '✗'} ${escapeHtml(check.id)}: ${escapeHtml(check.detail)}</span>`)
      .join(' ');

    const seasonRows = (normalized.seasonPokemon ?? [])
      .map(
        (row) => `<tr>
          <td>${row.slot}</td>
          <td>${escapeHtml(row.name ?? '-')}${pokemonMatchInfo(ocrResult.seasonPokemon[row.slot - 1]?.name)}</td>
          <td>${row.games ?? '-'}</td>
          <td>${row.winRate ?? '-'}${row.winRate != null ? '%' : ''}</td>
        </tr>`
      )
      .join('');

    const historyRows = (normalized.matchHistory ?? [])
      .map(
        (row) => `<tr>
          <td>${row.index}</td>
          <td>${row.rowConfidence != null ? `${Math.round(row.rowConfidence * 100)}%` : '-'}</td>
          <td>${escapeHtml(row.relativeTime ?? '-')}</td>
          <td>${escapeHtml(row.map ?? '-')}</td>
          <td>${escapeHtml(row.mode ?? '-')}</td>
          <td>${escapeHtml(row.badge ?? '-')}</td>
          <td>${row.level ?? '-'}</td>
          <td>${row.topValue ?? '-'} / ${row.bottomValue ?? '-'}</td>
          <td>${row.ko ?? '-'} / ${row.assist ?? '-'} / ${row.interrupt ?? '-'}</td>
          <td>${escapeHtml(row.damage ?? '-')}</td>
          <td>${escapeHtml(row.damageTaken ?? '-')}</td>
          <td>${escapeHtml(row.healing ?? '-')}</td>
        </tr>`
      )
      .join('');

    const historyNote = meta.historyMethod === 'dynamic'
      ? `動的行検出: ${meta.historyRowCount ?? (normalized.matchHistory ?? []).length}行`
      : '固定レイアウト(フォールバック)';

    // 動的行検出では5行未満もあり得るため、見出しの件数は実行結果から動的に出す。
    // フォールバック時は従来どおりの固定ラベルを維持する。
    const historyCountLabel = meta.historyMethod === 'dynamic'
      ? `表示中の${(normalized.matchHistory ?? []).length}件`
      : '表示中の5件';

    // 保存対象外となった低信頼行の件数(表示との差分)。0件なら何も出さない。
    const gatedHistoryCount =
      (normalized.matchHistory ?? []).length - (supplementalMeta?.matchHistory?.length ?? 0);

    resultsEl.innerHTML = `
      <section class="ocr-result-group">
        <h3>Profile</h3>
        ${fieldRow({ label: 'Player', field: fields.playerName, inputName: 'name' })}
        ${fieldRow({ label: 'Guild', field: fields.guild })}
        ${fieldRow({ label: 'UID', field: fields.uid, inputName: 'uid' })}
        ${fieldRow({ label: 'Favorite', field: fields.favoritePokemon })}
      </section>

      ${rankGroupHtml(fields, profile, conflicts.conflicted)}

      <section class="ocr-result-group">
        <h3>Summary</h3>
        <div class="ocr-summary-grid">
          ${fieldRow({ label: 'Win Rate', field: fields.winRate, inputName: 'win_rate', conflict: conflicts.conflicted.has('winRate') })}
          ${fieldRow({ label: 'Battles', field: fields.battles, inputName: 'battles', conflict: conflicts.conflicted.has('battles') })}
          ${fieldRow({ label: 'Wins', field: fields.wins, conflict: conflicts.conflicted.has('wins') })}
          ${fieldRow({ label: 'Losses', field: fields.losses, conflict: conflicts.conflicted.has('losses') })}
          ${fieldRow({ label: 'MVP%', field: fields.mvpRate })}
          ${fieldRow({ label: 'MVPs', field: fields.mvps })}
          ${fieldRow({ label: 'Knockouts', field: fields.knockouts })}
          ${fieldRow({ label: 'Score', field: fields.score })}
          ${streakTripleHtml(fields)}
        </div>
        <div class="ocr-cross-checks">${crossChecks}</div>
      </section>

      <section class="ocr-result-group">
        <h3>Season Pokémon</h3>
        <table class="table ocr-subtable">
          <thead><tr><th>#</th><th>Pokémon</th><th>Games</th><th>Win%</th></tr></thead>
          <tbody>${seasonRows}</tbody>
        </table>
      </section>

      <section class="ocr-result-group">
        <h3>Match History (${escapeHtml(historyCountLabel)})</h3>
        <p class="hint ocr-history-note">${escapeHtml(historyNote)}</p>
        <table class="table ocr-subtable">
          <thead><tr><th>#</th><th>行信頼</th><th>Time</th><th>Map</th><th>Mode</th><th>Badge</th><th>Lv</th><th>トップ値 / ボトム値</th><th>K/A/I</th><th>DMG</th><th>TKN</th><th>HEAL</th></tr></thead>
          <tbody>${historyRows}</tbody>
        </table>
        ${gatedHistoryCount > 0 ? `<p class="hint">低信頼${gatedHistoryCount}行は保存対象外</p>` : ''}
        <p class="hint">対戦履歴・シーズンポケモンもスナップショットとして登録されます。</p>
      </section>`;

    // ROIハイライト(クリック)
    for (const element of resultsEl.querySelectorAll('[data-region]')) {
      element.addEventListener('click', () => overlay.highlight(element.dataset.region));
    }
    // 編集 → editableEntry へ反映
    const NUMERIC_ENTRY_KEYS = new Set(['win_rate', 'battles', 'rank_points', 'rank_class']);
    for (const input of resultsEl.querySelectorAll('[data-entry]')) {
      input.addEventListener('change', () => {
        const key = input.dataset.entry;
        const value = input.value.trim();
        if (value === '') {
          delete editableEntry[key];
        } else {
          editableEntry[key] = NUMERIC_ENTRY_KEYS.has(key) ? Number(value) : value;
        }
        sendPreviewBtn.disabled = !editableEntry.name;
      });
    }

    updateReviewFlag(fields, conflicts);
    renderDebugPanel();
    updateOverlayRegions();
  }

  function pokemonMatchInfo(nameField) {
    const match = nameField?.pokemonMatch;
    if (!match?.name) return '';
    const pct = Math.round((match.similarity ?? 0) * 100);
    return ` <span class="hint">(照合: ${escapeHtml(match.name)} ${pct}%)</span>`;
  }

  function updateOverlayRegions() {
    const { ocrResult } = lastRun;
    const regions = [];
    const collect = (value) => {
      if (!value?.regionKey) return;
      regions.push({
        regionKey: value.regionKey,
        box: value.box,
        text: value.text,
        level: value.label === 'anchor' ? 'anchor' : levelFor(value.confidence),
      });
    };
    for (const anchor of ocrResult.anchors) collect(anchor);
    for (const value of Object.values(ocrResult.profile)) collect(value);
    for (const value of Object.values(ocrResult.summary)) collect(value);
    for (const row of ocrResult.seasonPokemon) for (const value of Object.values(row)) collect(value);
    for (const row of ocrResult.matchHistory) for (const value of Object.values(row)) collect(value);
    overlay.setRegions(regions);
    overlay.setShowAll(debugToggle.checked);
  }

  // ---- debug ----
  function renderDebugPanel() {
    if (!debugToggle.checked || !lastRun) {
      debugPanel.innerHTML = '';
      debugPanel.classList.add('hidden');
      return;
    }
    debugPanel.classList.remove('hidden');
    const { ocrResult, normalized, wallMs } = window.__unitexOcrLastResult ?? {};
    const rows = [];
    const pushField = (value, group) => {
      if (!value?.regionKey) return;
      rows.push(`<tr>
        <td>${escapeHtml(group)}</td>
        <td>${escapeHtml(value.regionKey)}</td>
        <td>${escapeHtml(value.text)}</td>
        <td>${Math.round((value.confidence ?? 0) * 100)}%</td>
        <td>${escapeHtml(value.method ?? '-')}</td>
        <td>${value.totalMs != null ? Math.round(value.totalMs) : '-'}ms</td>
      </tr>`);
    };
    for (const anchor of ocrResult.anchors) pushField(anchor, 'anchor');
    for (const [key, value] of Object.entries(ocrResult.profile)) pushField(value, `profile.${key}`);
    for (const [key, value] of Object.entries(ocrResult.summary)) pushField(value, `summary.${key}`);
    for (const row of ocrResult.seasonPokemon) for (const [key, value] of Object.entries(row)) pushField(value, `season${row.slot}.${key}`);
    for (const row of ocrResult.matchHistory) for (const [key, value] of Object.entries(row)) pushField(value, `history${row.slot}.${key}`);

    const meta = ocrResult.meta;
    debugPanel.innerHTML = `
      <h4>Debug (管理者用・ローカル表示のみ)</h4>
      <div class="ocr-debug-meta">
        <span>screen: ${meta.screen.supported ? 'uniteapi-profile' : 'unsupported'} (score ${meta.screen.score.toFixed(2)})</span>
        <span>backend: ${escapeHtml(meta.backendLabel)}</span>
        <span>model load: ${(meta.modelLoadMs / 1000).toFixed(2)}s</span>
        <span>total: ${(meta.totalMs / 1000).toFixed(2)}s (wall ${(wallMs / 1000).toFixed(2)}s)</span>
        <span>image: ${meta.imageSize.width}x${meta.imageSize.height}</span>
      </div>
      <table class="table ocr-subtable">
        <thead><tr><th>group</th><th>region</th><th>raw text</th><th>conf</th><th>method</th><th>time</th></tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table>`;
  }

  debugToggle.addEventListener('change', () => {
    if (lastRun) {
      updateOverlayRegions();
      renderDebugPanel();
    }
  });

  exportDebugBtn.addEventListener('click', () => {
    if (!window.__unitexOcrLastResult) return;
    exportDebugJson(window.__unitexOcrLastResult, `unitex-ocr-debug-${Date.now()}.json`);
  });

  // ---- 低信頼項目だけ確認 ----
  lowConfidenceBtn.addEventListener('click', () => {
    if (!lastRun) return;
    const lowKeys = Object.entries(lastRun.normalized.fields)
      .filter(([, field]) => levelFor(field.confidence) !== 'high')
      .map(([key, field]) => ({ key, field }));
    if (lowKeys.length === 0) {
      addLog('ok', '低信頼項目はありません');
      return;
    }
    addLog('info', `低信頼項目 ${lowKeys.length}件: ${lowKeys.map((e) => e.key).join(', ')}`);
    const first = resultsEl.querySelector(`[data-region="${lowKeys[0].field.regionKey}"]`);
    if (first) {
      first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      overlay.highlight(lowKeys[0].field.regionKey);
    }
  });

  // ---- プレビューへ反映(既存importフローへ) ----
  sendPreviewBtn.addEventListener('click', () => {
    if (!editableEntry.name) return;
    if (window.UniteXImportPage?.loadEntries) {
      const row = { ...editableEntry };
      if (supplementalMeta) row.meta = supplementalMeta;
      window.UniteXImportPage.loadEntries([row]);
      addLog('info', 'プレビューへ反映しました。確認して登録してください。');
    } else {
      addLog('error', 'プレビュー機能に接続できませんでした');
    }
  });
})();
