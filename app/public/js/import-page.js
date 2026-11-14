/* UniteX import page logic (ES module; shares import-revalidate.js with node tests). */
import { createRevalidationCoordinator } from './import-revalidate.js';

(() => {
  const $ = (sel) => document.querySelector(sel);
  const rowsEl = $('#rows');
  const rowTemplate = $('#row-template');
  const previewTableEl = $('#preview-table');
  const batchMessagesEl = $('#batch-messages');
  const registerBtn = $('#btn-register');
  const statusEl = $('#register-status');
  const revalidateBtn = document.createElement('button');
  revalidateBtn.type = 'button';
  revalidateBtn.textContent = '再検証';
  revalidateBtn.style.display = 'none';
  revalidateBtn.addEventListener('click', () => void revalidatePreview());
  registerBtn.after(revalidateBtn);

  let previewPayload = null;
  let submitting = false;
  /** プレビューの由来 ('manual' | 'ocr')。doRegister の source として送出する。 */
  let previewSource = 'manual';
  /** index -> プレビュー行の補助データ(meta)。OCR由来の行のみ持ち、手入力行は持たない。 */
  const previewMetaByIndex = new Map();
  /** index -> プレビューpayloadの元エントリ。indexは行除外やg付き再プレビューで
   * 非連続になり得るため、entries配列の「位置」とは決して混同しない。 */
  const previewEntriesByIndex = new Map();
  /** index -> 最新の再検証結果。編集でstaleになった行はcoordinatorが破棄させる。 */
  const revalidatedByIndex = new Map();
  /**
   * 再検証の調整役。dirty集合・epoch・送信ticketを一元管理し、
   * fail-closed (失敗時はdirty維持) と stale防止 (古い応答の破棄) を保証する。
   * ふるまいの回帰テストは tests/import-revalidate.test.js。
   */
  const revalidator = createRevalidationCoordinator();
  /** 最新プレビューのbatch conflicts。 */
  let previewConflicts = [];
  /** 明示確認済みの重複conflictキー。 */
  const ackedConflicts = new Set();
  let revalidateTimer = null;
  let revalidateAbort = null;

  function showRetry() { revalidateBtn.style.display = ''; }
  function hideRetry() { revalidateBtn.style.display = 'none'; }

  const FIELD_NAMES = [
    'name', 'rank', 'win_rate', 'battles', 'role', 'discord_user_id', 'uid',
    'rank_class', 'rank_points', 'mvp_rate', 'wins', 'losses', 'mvps', 'knockouts',
    'peak_rank', 'peak_rank_class', 'peak_rank_points',
    'score', 'streak_current', 'streak_loss', 'streak_best', 'guild', 'favorite_pokemon',
  ];

  const RANKS = ['', 'Beginner', 'Great', 'Expert', 'Veteran', 'Ultra', 'Master', 'Legend'];
  const RANK_CLASS_OPTIONS = ['', '5', '4', '3', '2', '1'];
  const ROLES = ['', 'Attacker', 'Speedster', 'All-Rounder', 'Defender', 'Supporter'];
  const CLASS_RANKS = new Set(['Beginner', 'Great', 'Expert', 'Veteran', 'Ultra']);
  const MP_RANKS = new Set(['Master', 'Legend']);

  /**
   * DOM(snake_case) -> サーバー data キー。
   * core/validation.js の data は camelCase(winRate, discordUserId, rankClass...)のため、
   * 複数語フィールドのみ変換し、単語系(wins, losses等)はそのまま送る。
   */
  const SERVER_KEY_BY_DOM_NAME = {
    win_rate: 'winRate',
    discord_user_id: 'discordUserId',
    rank_class: 'rankClass',
    rank_points: 'rankPoints',
    peak_rank: 'peakRank',
    peak_rank_class: 'peakRankClass',
    peak_rank_points: 'peakRankPoints',
    mvp_rate: 'mvpRate',
    favorite_pokemon: 'favoritePokemon',
  };

  function serverKeyFor(domName) {
    return SERVER_KEY_BY_DOM_NAME[domName] ?? domName;
  }

  /** サーバー field 名(errors/suggestions の e.field) -> DOM name。 */
  function fieldNameFor(field) {
    // 旧フィールド名 'rating' は単一のMP入力(rank_points)へ寄せる。
    // レガシーの不一致コンフリクト等(field:'rating')もMP列でハイライトされるようにする。
    if (field === 'rating') return 'rank_points';
    for (const [domName, serverKey] of Object.entries(SERVER_KEY_BY_DOM_NAME)) {
      if (serverKey === field) return domName;
    }
    return field;
  }

  /**
   * Rank連動のClass/MP切替。scope内の [data-rank-field]/[data-peak-field] を
   * Rankに応じて表示し、不要になった側の値はクリアする(clear=trueはユーザー操作時のみ。
   * 初回描画時は値を保持してエラーの証跡を残す)。
   */
  function applyRankLink(scope, { clear = false } = {}) {
    const toggle = (selectName, kind) => {
      const select = scope.querySelector(`[data-field="${selectName}"], [name="${selectName}"]`);
      const rank = select?.value ?? '';
      const classEl = scope.querySelector(
        kind === 'rank' ? '[data-rank-field="class"]' : '[data-peak-field="class"]'
      );
      const mpEl = scope.querySelector(
        kind === 'rank' ? '[data-rank-field="mp"]' : '[data-peak-field="mp"]'
      );
      const show = (el) => { if (el) el.style.display = ''; };
      const hide = (el) => {
        if (!el) return;
        el.style.display = 'none';
        if (clear) {
          const input = el.querySelector('input, select');
          if (input) input.value = '';
        }
      };
      if (CLASS_RANKS.has(rank)) { show(classEl); hide(mpEl); }
      else if (MP_RANKS.has(rank)) { hide(classEl); show(mpEl); }
      else { show(classEl); show(mpEl); }
    };
    toggle('rank', 'rank');
    toggle('peak_rank', 'peak');
  }

  function addRow(values = {}) {
    const node = rowTemplate.content.cloneNode(true);
    const fieldset = node.querySelector('fieldset');
    fieldset.querySelector('.remove-row').addEventListener('click', () => fieldset.remove());
    for (const [key, value] of Object.entries(values)) {
      const input = fieldset.querySelector(`[name="${key}"]`);
      if (input && value !== null && value !== undefined) input.value = String(value);
    }
    for (const name of ['rank', 'peak_rank']) {
      const select = fieldset.querySelector(`[name="${name}"]`);
      if (select) select.addEventListener('change', () => applyRankLink(fieldset, { clear: true }));
    }
    rowsEl.appendChild(node);
    applyRankLink(fieldset);
    return fieldset;
  }

  function collectRows() {
    return [...rowsEl.querySelectorAll('fieldset')].map((fieldset) => {
      const entry = {};
      for (const name of FIELD_NAMES) {
        const input = fieldset.querySelector(`[name="${name}"]`);
        const value = input ? input.value.trim() : '';
        if (value !== '') entry[name] = value;
      }
      return entry;
    });
  }

  function messageOf(body, status) {
    if (!body || typeof body !== 'object') return `HTTP ${status}`;
    if (typeof body.error === 'string' && body.error) return body.error;
    if (typeof body.message === 'string' && body.message) return body.message;
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      return body.errors.map((e) => (typeof e === 'string' ? e : e?.message ?? JSON.stringify(e))).join(' / ');
    }
    if (Array.isArray(body.parserErrors) && body.parserErrors.length > 0) {
      return body.parserErrors.join(' / ');
    }
    return `HTTP ${status}`;
  }

  async function postJson(url, body, signal) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    let json = null;
    try {
      const text = await response.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      // 400のプレビュー整形レスポンスはそのまま返し、呼び出し側で描画できるようにする。
      if (response.status === 400 && json && Array.isArray(json.entries)) return json;
      const error = new Error(messageOf(json, response.status));
      error.status = response.status;
      error.body = json;
      throw error;
    }
    return json;
  }

  function badge(kind, text) {
    const span = document.createElement('span');
    span.className = `badge ${kind}`;
    span.textContent = text;
    return span;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function candidateOptions(entry) {
    if (entry.ocrResolution) {
      return `<option value="update:${entry.ocrResolution.playerId}" selected>既存プレイヤーへサンプル追加(ID:${entry.ocrResolution.playerId})</option>`;
    }
    const options = entry.candidates.map(
      (c) => `<option value="update:${c.playerId}" ${entry.suggestedResolution.action === 'update' && entry.suggestedResolution.playerId === c.playerId ? 'selected' : ''}>
        ${escapeHtml(c.uniteName)} を更新(ID:${c.playerId}${c.matchTypes.length ? ' / ' + escapeHtml(c.matchTypes.join(',')) : ''})</option>`
    );
    options.unshift(
      `<option value="create" ${entry.suggestedResolution.action === 'create' ? 'selected' : ''}>別プレイヤーとして新規登録</option>`
    );
    return options.join('');
  }

  function conflictKey(conflict) {
    return `${conflict.type}:${[...(conflict.indices ?? [])].sort((a, b) => a - b).join(',')}`;
  }

  function renderBatchMessages(payload) {
    batchMessagesEl.innerHTML = '';
    for (const message of payload.parserErrors ?? []) {
      batchMessagesEl.appendChild(badge('error', message));
    }
    for (const conflict of payload.conflicts ?? []) {
      const wrap = document.createElement('div');
      wrap.className = 'conflict-ack';
      wrap.appendChild(badge('warn', conflict.message));
      if (conflict.type === 'duplicate-name') {
        const key = conflictKey(conflict);
        const label = document.createElement('label');
        label.className = 'hint';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = ackedConflicts.has(key);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) ackedConflicts.add(key);
          else ackedConflicts.delete(key);
          updateRegisterState();
        });
        label.appendChild(checkbox);
        label.appendChild(document.createTextNode(' 重複を承知して登録する(別プレイヤーであることを確認済み)'));
        wrap.appendChild(label);
      }
      batchMessagesEl.appendChild(wrap);
    }
  }

  function selectCell(field, options, current, flagClass = '') {
    return `<select data-field="${escapeHtml(field)}" class="${flagClass}">${options.map(
      (r) => `<option value="${escapeHtml(r)}" ${String(current ?? '') === r ? 'selected' : ''}>${escapeHtml(r)}</option>`
    ).join('')}</select>`;
  }

  /** error -> is-invalid / warning -> is-warn / suggestion -> is-suggest の順で適用。 */
  function flagClassFor(entry, field) {
    const domField = fieldNameFor(field);
    const matches = (item) =>
      fieldNameFor(item.field) === domField || item.field === serverKeyFor(domField);
    if (entry.errors.some(matches)) return 'is-invalid';
    if (entry.warnings.some(matches)) return 'is-warn';
    if (entry.suggestions.some(matches)) return 'is-suggest';
    return '';
  }

  function inputCellHtml(field, value, flagClass = '') {
    return `<input data-field="${escapeHtml(field)}" value="${escapeHtml(value ?? '')}" class="${flagClass}">`;
  }

  function detailField(labelText, innerHtml) {
    return `<label><span>${escapeHtml(labelText)}</span>${innerHtml}</label>`;
  }

  function statusBadgesHtml(entry) {
    const parts = [];
    if (entry.ok) parts.push('<span class="badge ok">OK</span>');
    for (const err of entry.errors) parts.push(`<span class="badge error">${escapeHtml(err.field)}: ${escapeHtml(err.message)}</span>`);
    for (const warn of entry.warnings) parts.push(`<span class="badge warn">${escapeHtml(warn.message)}</span>`);
    for (const sug of entry.suggestions) parts.push(`<span class="badge suggest">${escapeHtml(sug.message)}</span>`);
    return `<div class="badges">${parts.join('')}</div>`;
  }

  function rowScope(index) {
    const mainTr = previewTableEl.querySelector(`tr[data-index="${index}"]`);
    const detailTr = previewTableEl.querySelector(`tr[data-detail-for="${index}"]`);
    return { mainTr, detailTr };
  }

  function fieldInput(index, domField) {
    const { mainTr, detailTr } = rowScope(index);
    return (
      mainTr?.querySelector(`[data-field="${domField}"]`)
      ?? detailTr?.querySelector(`[data-field="${domField}"]`)
      ?? null
    );
  }

  function renderPreview(payload) {
    previewPayload = payload;
    previewTableEl.innerHTML = '';
    previewMetaByIndex.clear();
    previewEntriesByIndex.clear();
    revalidatedByIndex.clear();
    revalidator.reset();
    hideRetry();
    statusEl.textContent = '';
    ackedConflicts.clear();
    previewConflicts = payload.conflicts ?? [];
    renderBatchMessages(payload);
    if (!payload.entries?.length) {
      previewTableEl.innerHTML = '<p class="hint">プレビューする行がありません。</p>';
      updateRegisterState();
      return;
    }

    const table = document.createElement('table');
    table.className = 'preview-table preview-compact';
    table.innerHTML = `
      <thead><tr>
        <th>#</th><th>Name</th><th>Rank</th><th>Class/MP</th><th>Win%</th><th>Battles</th>
        <th>Role</th><th>状態</th><th>登録方法</th><th></th><th></th>
      </tr></thead><tbody></tbody>`;
    const tbody = table.querySelector('tbody');

    for (const entry of payload.entries) {
      const tr = document.createElement('tr');
      tr.dataset.index = String(entry.index);
      if (!entry.ok) tr.classList.add('row-error');
      previewEntriesByIndex.set(entry.index, entry);
      if (entry.meta != null) previewMetaByIndex.set(entry.index, entry.meta);

      const cell = (html, className = '') => {
        const td = document.createElement('td');
        if (className) td.className = className;
        td.innerHTML = html;
        return td;
      };

      const indexTd = cell(String(entry.index + 1));
      if (previewMetaByIndex.has(entry.index)) {
        indexTd.title = '📎 スナップショット付き(対戦履歴・シーズンポケモン)';
      }
      tr.appendChild(indexTd);
      tr.appendChild(cell(inputCellHtml('name', entry.data.name, flagClassFor(entry, 'name'))));
      tr.appendChild(cell(selectCell('rank', RANKS, entry.data.rank, flagClassFor(entry, 'rank'))));
      tr.appendChild(cell(
        `<span data-rank-field="class">${selectCell('rank_class', RANK_CLASS_OPTIONS, entry.data.rankClass, flagClassFor(entry, 'rank_class'))}</span>`
        + `<span data-rank-field="mp">${inputCellHtml('rank_points', entry.data.rankPoints ?? entry.data.rating, flagClassFor(entry, 'rank_points'))}</span>`
      ));
      tr.appendChild(cell(inputCellHtml('win_rate', entry.data.winRate, flagClassFor(entry, 'win_rate'))));
      tr.appendChild(cell(inputCellHtml('battles', entry.data.battles, flagClassFor(entry, 'battles'))));
      tr.appendChild(cell(selectCell('role', ROLES, entry.data.role, flagClassFor(entry, 'role'))));

      const statusTd = document.createElement('td');
      statusTd.className = 'status-cell';
      statusTd.innerHTML = statusBadgesHtml(entry);
      tr.appendChild(statusTd);

      const resolveTd = document.createElement('td');
      if (entry.ocrResolution) {
        resolveTd.innerHTML = `<div class="conflict-pick"><span class="badge ok">既存プレイヤーへサンプル追加</span><select data-resolution hidden>${candidateOptions(entry)}</select></div>`;
      } else if (entry.candidates?.length) {
        resolveTd.innerHTML = `<div class="conflict-pick"><select data-resolution>${candidateOptions(entry)}</select></div>`;
      } else {
        resolveTd.innerHTML = '<span class="hint">新規登録</span>';
      }
      tr.appendChild(resolveTd);

      const expandTd = document.createElement('td');
      const expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.textContent = '詳細';
      expandTd.appendChild(expandBtn);
      tr.appendChild(expandTd);

      const removeTd = document.createElement('td');
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.textContent = '除外';
      removeBtn.addEventListener('click', () => {
        const { detailTr } = rowScope(entry.index);
        detailTr?.remove();
        tr.remove();
        previewEntriesByIndex.delete(entry.index);
        previewMetaByIndex.delete(entry.index);
        revalidatedByIndex.delete(entry.index);
        revalidator.drop(entry.index);
        scheduleRevalidate();
        updateRegisterState();
      });
      removeTd.appendChild(removeBtn);
      tr.appendChild(removeTd);
      tbody.appendChild(tr);

      const detailTr = document.createElement('tr');
      detailTr.dataset.detailFor = String(entry.index);
      detailTr.className = `detail-row${entry.ok ? ' hidden' : ''}`;
      if (!entry.ok) {
        tr.classList.add('row-error');
        detailTr.classList.add('row-error');
      }
      const detailTd = document.createElement('td');
      detailTd.colSpan = 11;
      detailTd.innerHTML = `<div class="detail-grid">`
        + detailField('最高ランク', selectCell('peak_rank', RANKS, entry.data.peakRank, flagClassFor(entry, 'peak_rank')))
        + detailField('最高Class', `<span data-peak-field="class">${selectCell('peak_rank_class', RANK_CLASS_OPTIONS, entry.data.peakRankClass, flagClassFor(entry, 'peak_rank_class'))}</span>`)
        + detailField('最高MP', `<span data-peak-field="mp">${inputCellHtml('peak_rank_points', entry.data.peakRankPoints, flagClassFor(entry, 'peak_rank_points'))}</span>`)
        + detailField('MVP%', inputCellHtml('mvp_rate', entry.data.mvpRate, flagClassFor(entry, 'mvp_rate')))
        + detailField('Wins', inputCellHtml('wins', entry.data.wins, flagClassFor(entry, 'wins')))
        + detailField('Losses', inputCellHtml('losses', entry.data.losses, flagClassFor(entry, 'losses')))
        + detailField('MVPs', inputCellHtml('mvps', entry.data.mvps, flagClassFor(entry, 'mvps')))
        + detailField('KO', inputCellHtml('knockouts', entry.data.knockouts, flagClassFor(entry, 'knockouts')))
        + detailField('Score', inputCellHtml('score', entry.data.score, flagClassFor(entry, 'score')))
        + detailField('連勝', inputCellHtml('streak_current', entry.data.streakCurrent, flagClassFor(entry, 'streak_current')))
        + detailField('連敗', inputCellHtml('streak_loss', entry.data.streakLoss, flagClassFor(entry, 'streak_loss')))
        + detailField('最多連勝', inputCellHtml('streak_best', entry.data.streakBest, flagClassFor(entry, 'streak_best')))
        + detailField('Guild', inputCellHtml('guild', entry.data.guild, flagClassFor(entry, 'guild')))
        + detailField('Fav', inputCellHtml('favorite_pokemon', entry.data.favoritePokemon, flagClassFor(entry, 'favorite_pokemon')))
        + detailField('Discord ID', inputCellHtml('discord_user_id', entry.data.discordUserId, flagClassFor(entry, 'discord_user_id')))
        + detailField('UID', inputCellHtml('uid', entry.data.uid, flagClassFor(entry, 'uid')))
        + `</div>`;
      detailTr.appendChild(detailTd);
      tbody.appendChild(detailTr);

      expandBtn.addEventListener('click', () => {
        detailTr.classList.toggle('hidden');
        expandBtn.textContent = detailTr.classList.contains('hidden') ? '詳細' : '閉じる';
      });

      // Rank連動: プレビュー行でも不要側を隠し、切替時は値をクリアする。
      const rankSelect = tr.querySelector('[data-field="rank"]');
      const peakSelect = detailTr.querySelector('[data-field="peak_rank"]');
      const applyBoth = (clear) => {
        applyRankLink(tr, { clear });
        applyRankLink(detailTr, { clear });
      };
      if (rankSelect) rankSelect.addEventListener('change', () => { applyBoth(true); markPreviewDirty(entry.index); });
      if (peakSelect) peakSelect.addEventListener('change', () => { applyBoth(true); markPreviewDirty(entry.index); });
      applyBoth(false);

      for (const input of tr.querySelectorAll('[data-field]')) {
        input.addEventListener('input', () => markPreviewDirty(entry.index));
      }
      for (const input of detailTr.querySelectorAll('[data-field]')) {
        input.addEventListener('input', () => markPreviewDirty(entry.index));
      }
      const resolutionSelect = tr.querySelector('[data-resolution]');
      if (resolutionSelect) resolutionSelect.addEventListener('change', () => updateRegisterState());
    }
    previewTableEl.appendChild(table);

    // Suggestion apply buttons
    for (const suggestion of payload.entries.flatMap((e) => e.suggestions.map((s) => ({ index: e.index, ...s })))) {
      const domField = fieldNameFor(suggestion.field);
      const input = fieldInput(suggestion.index, domField);
      if (!input) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = `${domField} に ${suggestion.value} を適用`;
      btn.style.marginTop = '2px';
      btn.addEventListener('click', () => {
        input.value = String(suggestion.value);
        btn.disabled = true;
        markPreviewDirty(suggestion.index);
      });
      input.closest('td, label')?.appendChild(btn);
    }
    updateRegisterState();
  }

  /** Read possibly-edited preview rows (main + detail) back into entries. */
  function collectPreviewEntries() {
    return [...previewTableEl.querySelectorAll('tr[data-index]')].map((tr) => {
      const index = Number(tr.dataset.index);
      // 元エントリはindex(行の識別子)で引く。entries[index]のような
      // 位置アクセスは非連続index([0,2]等)で別行/undefinedを指してしまう。
      const original = previewEntriesByIndex.get(index);
      const detailTr = previewTableEl.querySelector(`tr[data-detail-for="${index}"]`);
      const data = {};
      for (const scope of [tr, detailTr]) {
        if (!scope) continue;
        for (const input of scope.querySelectorAll('[data-field]')) {
          const value = input.value.trim();
          if (value !== '') data[serverKeyFor(input.dataset.field)] = value;
        }
      }
      let resolution = { action: 'create' };
      const select = tr.querySelector('[data-resolution]');
      if (select) {
        const [action, playerId] = select.value.split(':');
        resolution = action === 'update' ? { action, playerId: Number(playerId) } : { action };
      }
      const row = { index, data, resolution, originalOk: original ? original.ok : true };
      const meta = previewMetaByIndex.get(index);
      if (meta !== undefined) row.meta = meta;
      return row;
    });
  }

  function rowOk(entry) {
    if (revalidator.dirty.has(entry.index)) return false;
    const revalidated = revalidatedByIndex.get(entry.index);
    if (revalidated) return revalidated.ok;
    return entry.originalOk;
  }

  function updateRegisterState() {
    const entries = collectPreviewEntries();
    const hasError = entries.some((e) => !rowOk(e));
    const revalidating = revalidator.dirty.size > 0;
    const unacked = previewConflicts.filter(
      (c) => c.type === 'duplicate-name' && !ackedConflicts.has(conflictKey(c))
    );
    registerBtn.disabled =
      submitting || entries.length === 0 || hasError || revalidating || unacked.length > 0;
    if (hasError) registerBtn.title = 'エラー行があります';
    else if (revalidating) registerBtn.title = '再検証中です';
    else if (unacked.length > 0) registerBtn.title = '重複確認が必要です';
    else registerBtn.title = '';
  }

  function markPreviewDirty(index) {
    revalidatedByIndex.delete(index);
    revalidator.markDirty(index);
    updateRegisterState();
    scheduleRevalidate();
  }

  function scheduleRevalidate() {
    if (revalidateTimer) clearTimeout(revalidateTimer);
    revalidateTimer = setTimeout(() => void revalidatePreview(), 600);
  }

  async function revalidatePreview() {
    const entries = collectPreviewEntries();
    if (!entries.length) {
      revalidator.reset();
      hideRetry();
      statusEl.textContent = '';
      updateRegisterState();
      return;
    }
    // 新しい送信が古いin-flightをobsolete化する。abortは帯域節約のためで、
    // 正しさはticket(epoch/revision)が保証する。
    if (revalidateAbort) revalidateAbort.abort();
    revalidateAbort = new AbortController();
    const ticket = revalidator.begin();
    statusEl.textContent = '再検証中...';
    statusEl.className = '';
    hideRetry();
    try {
      const payload = await postJson('/api/import/preview', { source: previewSource, entries }, revalidateAbort.signal);
      // 古い応答は絶対に最新状態へ適用しない。
      if (!revalidator.isCurrent(ticket)) return;
      applyRevalidation(payload);
      statusEl.textContent = '';
    } catch (error) {
      if (!revalidator.isCurrent(ticket)) return;
      if (error?.name === 'AbortError') return;
      // fail-closed: dirtyを維持し、成功するまで登録不可のままにする。
      statusEl.textContent = `再検証に失敗しました: ${error.message}。再編集または「再検証」で再試行できます。`;
      statusEl.className = '';
      showRetry();
      updateRegisterState();
    }
  }

  function applyRevalidation(payload) {
    previewConflicts = payload.conflicts ?? [];
    // 既に解消されたconflictの確認状態は破棄する。
    const live = new Set(previewConflicts.map(conflictKey));
    for (const key of [...ackedConflicts]) {
      if (!live.has(key)) ackedConflicts.delete(key);
    }
    renderBatchMessages(payload);
    revalidatedByIndex.clear();
    for (const entry of payload.entries ?? []) {
      revalidatedByIndex.set(entry.index, entry);
      const { mainTr, detailTr } = rowScope(entry.index);
      if (mainTr) mainTr.classList.toggle('row-error', !entry.ok);
      if (detailTr) detailTr.classList.toggle('row-error', !entry.ok);
      const statusCell = mainTr?.querySelector('.status-cell');
      if (statusCell) statusCell.innerHTML = statusBadgesHtml(entry);
      for (const scope of [mainTr, detailTr]) {
        if (!scope) continue;
        for (const input of scope.querySelectorAll('[data-field]')) {
          input.classList.remove('is-invalid', 'is-warn', 'is-suggest');
          const flag = flagClassFor(entry, input.dataset.field);
          if (flag) input.classList.add(flag);
        }
      }
    }
    // 応答に含まれたindexのみdirty解除する (fail-closedのまま残りは検証待ち)。
    revalidator.applySuccess((payload.entries ?? []).map((entry) => entry.index));
    updateRegisterState();
  }

  async function doPreviewRows() {
    previewSource = 'manual';
    try {
      const entries = collectRows().filter((e) => Object.keys(e).length > 0);
      const payload = await postJson('/api/import/preview', { source: previewSource, entries });
      renderPreview(payload);
    } catch (error) {
      batchMessagesEl.innerHTML = '';
      batchMessagesEl.appendChild(badge('error', `プレビューに失敗しました: ${error.message}`));
      statusEl.textContent = '';
      updateRegisterState();
    }
  }

  async function doRegister() {
    if (submitting) return;
    submitting = true;
    registerBtn.disabled = true;
    statusEl.textContent = '登録中...';
    statusEl.className = '';
    try {
      const body = { source: previewSource, entries: collectPreviewEntries() };
      const result = await postJson('/api/players/register', body);
      const lines = [];
      if (result.registered?.length) {
        lines.push(`<span class="status-ok">登録成功: ${result.registered.length}件 (${result.registered.filter((r) => r.created).length}件新規 / ${result.registered.filter((r) => !r.created).length}件更新)</span>`);
      }
      for (const fail of result.failed ?? []) {
        lines.push(`<span class="status-fail">失敗 #${fail.index !== null ? fail.index + 1 : '-'} ${escapeHtml(fail.name ?? '')}: ${escapeHtml(fail.message)}</span>`);
      }
      statusEl.innerHTML = lines.join('<br>');
    } catch (error) {
      statusEl.innerHTML = `<span class="status-fail">登録に失敗しました: ${escapeHtml(error.message)}</span>`;
    } finally {
      submitting = false;
      updateRegisterState();
    }
  }

  $('#btn-add-row').addEventListener('click', () => addRow());
  $('#btn-preview-rows').addEventListener('click', () => void doPreviewRows());
  registerBtn.addEventListener('click', () => void doRegister());
  addRow();

  // OCRタブなど外部スクリプトから呼び出すAPI。
  // エントリは必ずサーバー側 core/validation.js で再検証される。
  window.UniteXImportPage = {
    async loadEntries(entries) {
      previewSource = 'ocr';
      try {
        const payload = await postJson('/api/import/preview', { source: previewSource, entries });
        renderPreview(payload);
        previewTableEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return payload;
      } catch (error) {
        batchMessagesEl.innerHTML = '';
        batchMessagesEl.appendChild(badge('error', `プレビューに失敗しました: ${error.message}`));
        updateRegisterState();
        return null;
      }
    },
  };
})();
