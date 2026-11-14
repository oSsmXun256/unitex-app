import { escapeHtml as esc, layout } from './layout.js';

function formatNumber(value) {
  return typeof value === 'number' ? value.toLocaleString('ja-JP') : '-';
}

function formatDateTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('ja-JP');
}

function rankClassName(rank) {
  return rank ? `rank-${String(rank).toLowerCase()}` : 'rank-unknown';
}

function rankBadge(stats, fallback = '未登録') {
  const label = formatRankV2(stats) ?? fallback;
  return `<span class="rank-badge ${esc(rankClassName(stats?.rank))}">${esc(label)}</span>`;
}

function percent(value) {
  return typeof value === 'number' ? `${value}%` : '-';
}

function sourceLabel(source) {
  return { ocr: 'OCR', manual: '手入力', discord: 'Discord', 'json-import': 'JSON取込', 'csv-import': 'CSV取込' }[source] ?? source ?? '-';
}

/** GET /players/import - OCR result multi-player import page. */
export function renderImportPage() {
  const body = `
<h1>UniteX Player Import</h1>
<p class="hint">
  手入力 / スクリーンショットOCR で複数プレイヤーをまとめて登録します。<br>
  登録前に必ずプレビューで確認・修正できます。OCR誤認識値は自動検出・警告されます。
</p>

<div class="tab-bar" id="import-tabs">
  <button id="tab-manual" type="button" class="active">手入力</button>
  <button id="tab-ocr" type="button">スクリーンショット OCR</button>
</div>

<section class="card" id="manual-section">
  <h2>手入力</h2>
  <div id="rows"></div>
  <button id="btn-add-row" type="button">+ プレイヤーを追加</button>
  <button id="btn-preview-rows" type="button">手入力をプレビューへ</button>
</section>

<section class="card hidden" id="ocr-section">
  <h2>スクリーンショット OCR</h2>
  <p class="hint">
    UniteAPIプロフィールページのスクリーンショットをドロップすると、ブラウザ内でOCRします(画像はサーバーへ送信されません)。<br>
    認識結果を確認・修正して「プレビューへ反映」→ 既存の確認フローで登録してください。
  </p>
  <div id="ocr-engine-status" class="ocr-engine-status">OCR Engine: 未初期化</div>
  <div id="ocr-dropzone" class="ocr-dropzone" role="button" tabindex="0" aria-label="スクリーンショットをドロップ">
    <p><strong>Drag &amp; Drop screenshot</strong></p>
    <p class="hint">or クリックでファイル選択 / Ctrl+V で貼り付け</p>
    <input type="file" id="ocr-file-input" accept="image/*" hidden>
  </div>
  <div class="ocr-layout">
    <div class="ocr-image-pane">
      <div class="ocr-canvas-wrap">
        <canvas id="ocr-overlay-canvas" width="10" height="10"></canvas>
      </div>
      <p class="hint">結果の項目をクリックすると、画像上の読み取り領域(ROI)を表示します。</p>
    </div>
    <div class="ocr-side-pane">
      <div id="ocr-progress" class="ocr-progress" aria-live="polite"></div>
      <div id="ocr-results"></div>
    </div>
  </div>
  <div class="ocr-actions">
    <label class="hint"><input type="checkbox" id="ocr-debug-toggle"> Debug mode</label>
    <button id="ocr-review-low" type="button" disabled>低信頼項目だけ確認</button>
    <span id="ocr-review-flag" class="review-flag hidden" role="status"></span>
    <button id="ocr-send-preview" type="button" disabled>プレビューへ反映</button>
    <button id="ocr-export-debug" type="button">debug JSON出力</button>
  </div>
  <div id="ocr-debug-panel" class="hidden"></div>
</section>

<section class="card" id="preview-section">
  <h2>プレビュー(確認・修正)</h2>
  <div id="batch-messages"></div>
  <div id="preview-table" class="preview-scroll"></div>
  <div class="submit-bar">
    <button id="btn-register" type="button" disabled>全件登録</button>
    <span id="register-status" role="status"></span>
  </div>
</section>

<template id="row-template">
  <fieldset class="player-row" data-index="">
    <legend>Player</legend>
    <label>Name<input name="name" required maxlength="50" placeholder="UNITE Name"></label>
    <label>Rank
      <select name="rank">
        <option value=""></option>
        <option>Beginner</option><option>Great</option><option>Expert</option>
        <option>Veteran</option><option>Ultra</option><option>Master</option><option>Legend</option>
      </select>
    </label>
    <label data-rank-field="class">Class
      <select name="rank_class">
        <option value=""></option><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option>
      </select>
    </label>
    <label data-rank-field="mp">MP (Master/Legend)<input name="rank_points" inputmode="numeric" placeholder="1700"></label>
    <label>最高ランク
      <select name="peak_rank">
        <option value=""></option>
        <option>Beginner</option><option>Great</option><option>Expert</option>
        <option>Veteran</option><option>Ultra</option><option>Master</option><option>Legend</option>
      </select>
    </label>
    <label data-peak-field="class">最高Class
      <select name="peak_rank_class">
        <option value=""></option><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option>
      </select>
    </label>
    <label data-peak-field="mp">最高MP (Master/Legend)<input name="peak_rank_points" inputmode="numeric" placeholder="3000"></label>
    <label>Win Rate %<input name="win_rate" inputmode="decimal" placeholder="54.3"></label>
    <label>Battles<input name="battles" inputmode="numeric" placeholder="3210"></label>
    <label>Main Role
      <select name="role">
        <option value=""></option>
        <option>Attacker</option><option>Speedster</option><option>All-Rounder</option>
        <option>Defender</option><option>Supporter</option>
      </select>
    </label>
    <label>Discord ID<input name="discord_user_id" placeholder="任意(15-21桁)"></label>
    <label>UID<input name="uid" inputmode="numeric" placeholder="任意"></label>
    <details class="advanced-fields">
      <summary>詳細スタッツ</summary>
      <div class="adv-grid">
        <label>MVP %<input name="mvp_rate" inputmode="decimal" placeholder="12.3"></label>
        <label>Wins<input name="wins" inputmode="numeric"></label>
        <label>Losses<input name="losses" inputmode="numeric"></label>
        <label>MVPs<input name="mvps" inputmode="numeric"></label>
        <label>Knockouts<input name="knockouts" inputmode="numeric"></label>
        <label>Score<input name="score" inputmode="numeric"></label>
        <label>Streak (current)<input name="streak_current" inputmode="numeric"></label>
        <label>Streak (loss)<input name="streak_loss" inputmode="numeric"></label>
        <label>Streak (best)<input name="streak_best" inputmode="numeric"></label>
        <label>Guild<input name="guild" maxlength="50"></label>
        <label>Fav Pokémon<input name="favorite_pokemon" maxlength="50"></label>
      </div>
    </details>
    <button type="button" class="remove-row" title="この行を削除">×</button>
  </fieldset>
</template>
<script type="module" src="/js/import-page.js"></script>
<script type="module" src="/js/ocr/ocr-page.js"></script>`;
  return layout({ title: 'Player Import', body });
}

/** GET /matches/import - two-screen match result OCR and confirmation page. */
export function renderMatchImportPage() {
  const body = `
<h1>Match Result Import</h1>
<p class="hint">
  公式のDetailとBattle Dataは2枚、UniteAPIのMatch Detailsは1枚を読み込みます。画像はブラウザ内だけでOCRされ、サーバーへ送信されません。<br>
  認識結果を編集・確認してから、保存方法を選択してください。Rating更新は10人のplayer mappingと確認チェックが必要です。
</p>

<section class="card">
  <div id="match-ocr-engine-status" class="ocr-engine-status">OCR Engine: 未初期化</div>
  <div id="match-dropzone" class="ocr-dropzone" role="button" tabindex="0" aria-label="試合結果スクリーンショットをドロップ">
    <p><strong>Detail / Battle Data / UniteAPI Match Details</strong></p>
    <p class="hint">公式画面はDetailとBattle Dataを1枚ずつ、UniteAPIはMatch Detailsを1枚だけ指定します。順番は問いません。</p>
    <input type="file" id="match-file-input" accept="image/*" multiple hidden>
  </div>
  <p><button id="match-new-match" type="button">新しい試合</button></p>
  <div id="match-screen-status" class="match-screen-status" aria-live="polite">
    <div id="match-screen-detail" class="match-screen-card"><strong>Detail</strong><span>未読み込み</span></div>
    <div id="match-screen-battle-data" class="match-screen-card"><strong>Battle Data</strong><span>未読み込み</span></div>
    <div id="match-screen-unite-api" class="match-screen-card"><strong>UniteAPI</strong><span>未読み込み</span></div>
  </div>
  <div id="match-ocr-progress" class="ocr-progress" aria-live="polite"></div>
  <div id="match-ocr-errors" class="form-errors hidden" role="alert"></div>
</section>

<section id="match-editor" class="card hidden">
  <h2>試合結果プレビュー</h2>
  <div class="match-summary row">
    <label>Winner<select id="match-winner"><option value="">未確定</option><option value="left">左 / WIN</option><option value="right">右 / WIN</option></select></label>
    <label>Left score<input id="match-left-score" inputmode="numeric"></label>
    <label>Right score<input id="match-right-score" inputmode="numeric"></label>
    <label>試合日時<input id="match-observed-at" type="datetime-local"></label>
    <span id="match-fingerprint" class="hint"></span>
  </div>
  <div id="match-merge-messages"></div>
  <div id="match-duplicate-warning" class="form-errors hidden" role="alert"></div>
  <div class="match-confirm-row hidden" id="match-allow-duplicate-row">
    <label><input type="checkbox" id="match-allow-duplicate"> 重複候補を承知で保存する(別試合であることを確認済み)</label>
  </div>
  <p class="hint">Pokémonは画像のアイコンから自動認識しません。各行で手動確認・入力してください（任意）。</p>
  <div id="match-player-table" class="preview-scroll"></div>
  <div class="match-confirm-row">
    <label><input type="checkbox" id="match-confirmed"> 内容を画像と照合し、人間が確認しました</label>
  </div>
  <div class="submit-bar match-actions">
    <button id="match-server-preview" type="button">Server Preview</button>
    <button id="match-save-only" type="button" disabled>保存のみ</button>
    <button id="match-save-rating" type="button" disabled>保存 + Rating更新</button>
    <span id="match-action-status" role="status"></span>
  </div>
  <div id="match-rating-preview"></div>
</section>
<script type="module" src="/js/match-ocr/match-ocr-page.js"></script>`;
  return layout({ title: 'Match Import', body });
}

/**
 * GET /players - simple player list.
 */
export function renderPlayersListPage(players) {
  const rows = players
    .map(
      (p) => `<tr>
        <td><a class="player-name-link" href="/players/${p.identity.id}">${esc(p.identity.uniteName)}</a></td>
        <td>${rankBadge(p.externalStats)}</td>
        <td class="numeric emphasis">${formatNumber(p.unitexRating.displayRate)}</td>
        <td class="numeric">${esc(percent(p.externalStats?.winRate))}</td>
        <td class="numeric">${formatNumber(p.externalStats?.battles)}</td>
        <td>${p.identity.discordUserId ? '<span class="badge ok">連携済み</span>' : '<span class="badge neutral">未連携</span>'}</td>
        <td><time datetime="${esc(p.identity.updatedAt)}" title="${esc(p.identity.updatedAt)}">${esc(formatDateTime(p.identity.updatedAt))}</time></td>
      </tr>`
    )
    .join('\n');
  const body = `
<div class="row page-heading"><div><h1>プレイヤー</h1><p class="hint">${players.length}人登録</p></div><a class="button-link" href="/players/import">プレイヤーを登録</a></div>
<section class="card table-card">
  <div class="preview-scroll"><table class="table player-list-table">
    <thead><tr><th>プレイヤー</th><th>現在ランク</th><th>UniteX Rate</th><th>勝率</th><th>総試合数</th><th>Discord</th><th>更新日時</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="empty-state">登録済みプレイヤーはいません。</td></tr>'}</tbody>
  </table></div>
</section>`;
  return layout({ title: 'Players', body });
}

/** GET /matches - saved match history. */
export function renderMatchesListPage(matches = []) {
  const rows = matches
    .map(
      (match) => `<tr>
        <td><a href="/matches/${esc(match.id)}">#${esc(match.id)}</a></td>
        <td><time datetime="${esc(match.observed_at)}" title="登録: ${esc(match.created_at ?? '')}">${esc(formatDateTime(match.observed_at))}</time></td>
        <td>${esc(match.winner_side === 'left' ? 'Team A' : 'Team B')}</td>
        <td class="numeric">${formatNumber(match.left_score)} - ${formatNumber(match.right_score)}</td>
        <td>${match.rating_updated ? '<span class="badge ok">Rating更新済み</span>' : '<span class="badge suggest">保存のみ</span>'}</td>
      </tr>`
    )
    .join('\n');
  const body = `
<div class="row page-heading"><div><h1>試合履歴</h1><p class="hint">${matches.length}試合</p></div><a class="button-link" href="/matches/import">試合結果を読み込む</a></div>
<p class="hint">試合日時の新しい順に表示しています。過去試合を後から登録しても時系列で並びます。</p>
<div class="preview-scroll"><table class="table">
  <thead><tr><th>ID</th><th>試合日時</th><th>勝利チーム</th><th>スコア</th><th>Rating</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="5" class="empty-state">保存済み試合はありません。</td></tr>'}</tbody>
</table></div>`;
  return layout({ title: 'Matches', body });
}

/** GET /matches/:id - saved match facts, stats, and persisted rating changes. */
export function renderMatchDetailPage(match) {
  if (!match) {
    return layout({
      title: 'Not found',
      body: '<h1>試合が見つかりません</h1><p><a href="/matches">試合一覧へ戻る</a></p>',
    });
  }
  const metric = (value, pct) => {
    const main = formatNumber(value);
    return pct == null ? main : `${main} (${percent(pct)})`;
  };
  const teamSection = (side, label, score) => {
    const winner = match.winner_side === side;
    const playerCards = (match.players ?? [])
      .filter((row) => row.side === side)
      .sort((a, b) => a.slot - b.slot)
      .map((row) => `<article class="match-player-card">
        <div class="match-player-identity">
          <span class="match-player-slot">${esc(row.slot)}</span>
          <div><strong>${esc(row.mapped_unite_name ?? row.player_name)}</strong>${row.mapped_unite_name && row.mapped_unite_name !== row.player_name ? `<small>OCR: ${esc(row.player_name)}</small>` : ''}</div>
          <span>${esc(row.pokemon ?? 'Pokémon未登録')}${row.level == null ? '' : ` / Lv.${esc(row.level)}`}</span>
        </div>
        <dl class="match-player-primary">
          <div><dt>Score</dt><dd>${formatNumber(row.score)}</dd></div>
          <div><dt>KO</dt><dd>${formatNumber(row.kos)}</dd></div>
          <div><dt>Assist</dt><dd>${formatNumber(row.assists)}</dd></div>
          <div><dt>Performance</dt><dd>${formatNumber(row.performance)}</dd></div>
        </dl>
        <dl class="match-player-combat">
          <div><dt>与ダメージ</dt><dd>${esc(metric(row.damage_dealt, row.damage_dealt_pct))}</dd></div>
          <div><dt>被ダメージ</dt><dd>${esc(metric(row.damage_taken, row.damage_taken_pct))}</dd></div>
          <div><dt>回復</dt><dd>${esc(metric(row.healing, row.healing_pct))}</dd></div>
        </dl>
      </article>`)
      .join('');
    return `<section class="match-team ${winner ? 'winner' : ''}">
      <header><div><h2>${esc(label)}</h2>${winner ? '<span class="badge ok">WIN</span>' : ''}</div><strong class="match-team-score">${formatNumber(score)}</strong></header>
      <div class="match-player-list">${playerCards || '<p class="empty-state">プレイヤーデータがありません。</p>'}</div>
    </section>`;
  };
  const ratingRows = (match.ratingChanges ?? [])
    .map(
      (row) => `<tr>
        <td>${esc(row.playerName ?? row.unite_name ?? row.player_id)}</td>
        <td>${esc(row.before?.mu ?? '-')} / ${esc(row.before?.sigma ?? '-')}</td>
        <td>${esc(row.after?.mu ?? row.mu)} / ${esc(row.after?.sigma ?? row.sigma)}</td>
        <td>${esc(row.delta?.mu ?? '-')}</td><td>${esc(row.after?.games ?? row.games)}</td>
      </tr>`
    )
    .join('\n');
  const body = `
<div class="row page-heading"><h1>Match #${esc(match.id)}</h1><a class="button-link" href="/matches">一覧へ戻る</a></div>
<section class="card">
  <dl class="kv">
    <dt>勝利チーム</dt><dd>${esc(match.winner_side === 'left' ? 'Team A' : 'Team B')}</dd>
    <dt>スコア</dt><dd>${formatNumber(match.left_score)} - ${formatNumber(match.right_score)}</dd>
    <dt>試合日時</dt><dd><time datetime="${esc(match.observed_at)}" title="${esc(match.observed_at)}">${esc(formatDateTime(match.observed_at))}</time></dd>
    <dt>取込方法</dt><dd>${esc(sourceLabel(match.source))}</dd>
    <dt>Rating</dt><dd>${match.rating_updated ? '<span class="badge ok">更新済み</span>' : '<span class="badge neutral">保存のみ</span>'}</dd>
  </dl>
  <details class="technical-details"><summary>識別情報</summary><code>${esc(match.source_fingerprint)}</code></details>
</section>
<div class="match-teams">${teamSection('left', 'Team A', match.left_score)}${teamSection('right', 'Team B', match.right_score)}</div>
<section class="card">
  <h2>Rating更新</h2>
  ${ratingRows ? `<div class="preview-scroll"><table class="table"><thead><tr><th>プレイヤー</th><th>更新前 μ/σ</th><th>更新後 μ/σ</th><th>変動 μ</th><th>記録試合数</th></tr></thead><tbody>${ratingRows}</tbody></table></div>` : '<p class="hint">この試合ではRatingを更新していません。</p>'}
</section>`;
  return layout({ title: `Match #${match.id}`, body });
}

function option(value, current, label = value) {
  return `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;
}

/** GET/POST /players/:id/edit - edit identity and the latest stats sample. */
export function renderPlayerEditPage(profile, errors = [], submitted = null) {
  if (!profile) {
    return layout({
      title: 'Not found',
      body: '<h1>プレイヤーが見つかりません</h1><p><a href="/players">一覧へ戻る</a></p>',
    });
  }
  const { identity, externalStats } = profile;
  const value = (submittedKey, fallback) =>
    submitted ? submitted[submittedKey] ?? '' : fallback ?? '';
  const rank = value('rank', externalStats?.rank);
  const peakRank = value('peak_rank', externalStats?.peakRank);
  const role = value('main_role', identity.mainRole);
  const errorHtml = errors.length
    ? `<div class="form-errors" role="alert"><ul>${errors
        .map((error) => `<li>${esc(error)}</li>`)
        .join('')}</ul></div>`
    : '';
  const body = `
<h1>${esc(identity.uniteName)} を編集</h1>
${errorHtml}
<form method="post" class="card edit-form">
  <fieldset><legend>基本情報</legend><div class="edit-fields">
    <label>ゲーム内表示名<input name="name" required maxlength="50" value="${esc(value('name', identity.uniteName))}"></label>
    <label>Discord ID<input name="discord_user_id" value="${esc(value('discord_user_id', identity.discordUserId))}" placeholder="15〜21桁"></label>
    <label>UID<input name="uid" value="${esc(value('uid', identity.uid))}" placeholder="#A-Z0-9"></label>
    <label>メインロール<select name="main_role">${option('', role, '')}${Object.keys(ROLE_LABELS).map((item) => option(item, role)).join('')}</select></label>
  </div></fieldset>
  <fieldset><legend>現在ランク</legend><div class="edit-fields">
    <label>ランク<select name="rank">${['', 'Beginner', 'Great', 'Expert', 'Veteran', 'Ultra', 'Master', 'Legend'].map((item) => option(item, rank)).join('')}</select></label>
    <label>Class<input name="rank_class" type="number" min="1" max="5" value="${esc(value('rank_class', externalStats?.rankClass))}"></label>
    <label>MP<input name="rank_points" type="number" min="0" value="${esc(value('rank_points', externalStats?.rankPoints))}"></label>
  </div></fieldset>
  <fieldset><legend>全シーズン最高ランク</legend><div class="edit-fields">
    <label>最高ランク<select name="peak_rank">${['', 'Beginner', 'Great', 'Expert', 'Veteran', 'Ultra', 'Master', 'Legend'].map((item) => option(item, peakRank)).join('')}</select></label>
    <label>最高Class<input name="peak_rank_class" type="number" min="1" max="5" value="${esc(value('peak_rank_class', externalStats?.peakRankClass))}"></label>
    <label>最高MP<input name="peak_rank_points" type="number" min="0" value="${esc(value('peak_rank_points', externalStats?.peakRankPoints))}"></label>
  </div></fieldset>
  <fieldset><legend>戦績</legend><div class="edit-fields">
    <label>勝率 %<input name="win_rate" type="number" min="0" max="100" step="0.1" value="${esc(value('win_rate', externalStats?.winRate))}"></label>
    <label>総試合数<input name="battles" type="number" min="0" step="1" value="${esc(value('battles', externalStats?.battles))}"></label>
    <label>勝利数<input name="wins" type="number" min="0" step="1" value="${esc(value('wins', externalStats?.wins))}"></label>
    <label>敗北数<input name="losses" type="number" min="0" step="1" value="${esc(value('losses', externalStats?.losses))}"></label>
    <label>MVP率 %<input name="mvp_rate" type="number" min="0" max="100" step="0.1" value="${esc(value('mvp_rate', externalStats?.mvpRate))}"></label>
    <label>MVP回数<input name="mvps" type="number" min="0" step="1" value="${esc(value('mvps', externalStats?.mvps))}"></label>
    <label>KO<input name="knockouts" type="number" min="0" step="1" value="${esc(value('knockouts', externalStats?.knockouts))}"></label>
    <label>スコア<input name="score" type="number" min="0" step="1" value="${esc(value('score', externalStats?.score))}"></label>
    <label>現在の連勝<input name="streak_current" type="number" min="0" step="1" value="${esc(value('streak_current', externalStats?.streakCurrent))}"></label>
    <label>現在の連敗<input name="streak_loss" type="number" min="0" step="1" value="${esc(value('streak_loss', externalStats?.streakLoss))}"></label>
    <label>最高連勝<input name="streak_best" type="number" min="0" step="1" value="${esc(value('streak_best', externalStats?.streakBest))}"></label>
    <label>ギルド<input name="guild" maxlength="50" value="${esc(value('guild', externalStats?.guild))}"></label>
    <label>お気に入りPokémon<input name="favorite_pokemon" maxlength="50" value="${esc(value('favorite_pokemon', externalStats?.favoritePokemon))}"></label>
  </div></fieldset>
  <div class="form-actions">
    <button type="submit">保存</button>
    <a href="/players/${identity.id}">キャンセル</a>
  </div>
</form>`;
  return layout({ title: `${identity.uniteName}を編集`, body });
}

/** GET /players/:id/delete - server-rendered destructive action confirmation. */
export function renderPlayerDeletePage(summary) {
  if (!summary) {
    return layout({
      title: 'Not found',
      body: '<h1>プレイヤーが見つかりません</h1><p><a href="/players">一覧へ戻る</a></p>',
    });
  }
  const { player, externalStats, ratings } = summary;
  const body = `
<h1>プレイヤーを削除</h1>
<section class="card delete-confirm">
  <p><strong>${esc(player.unite_name)}</strong> を本当に削除しますか？</p>
  <p>関連するExternal Stats ${esc(externalStats)}件、Rating ${esc(ratings)}件も削除されます。この操作は取り消せません。</p>
  <form method="post" class="form-actions">
    <button type="submit" class="danger">削除する</button>
    <a href="/players/${player.id}">キャンセル</a>
  </form>
</section>`;
  return layout({ title: `${player.unite_name}を削除`, body });
}

/** GET /teams - local team-balancing page. */
export function renderTeamBuilderPage(players) {
  const laneOptions = [
    ['', 'おまかせ'],
    ['top', 'Top'],
    ['central', 'Central'],
    ['bottom', 'Bottom'],
  ];
  const roleOptions = [
    ['', 'おまかせ'],
    ...Object.keys(ROLE_LABELS).map((role) => [role, ROLE_LABELS[role]]),
  ];
  const selectOptions = (options, current) => options
    .map(([value, label]) => `<option value="${esc(value)}"${value === (current ?? '') ? ' selected' : ''}>${esc(label)}</option>`)
    .join('');
  const playerRows = players
    .map(
      (player) => {
        const stats = player.externalStats ?? null;
        return `<div class="team-player">
        <label class="team-player-main">
          <input type="checkbox" name="playerId" value="${esc(player.id)}">
          <span class="team-player-name"><span class="team-player-result-name"><span>${esc(player.unite_name)}</span>${player.discord_name ? `<small class="team-player-discord-name">${esc(player.discord_name)}</small>` : ''}</span> ${rankBadge(stats, 'ランク未登録')}</span>
          ${player.main_role ? `<small>登録ロール: ${esc(ROLE_LABELS[player.main_role] ?? player.main_role)}</small>` : ''}
        </label>
        <div class="team-preferences">
          <label>第1希望<select data-preference="firstLane" data-player-id="${esc(player.id)}">${selectOptions(laneOptions, '')}</select></label>
          <label>第2希望<select data-preference="secondLane" data-player-id="${esc(player.id)}">${selectOptions(laneOptions, '')}</select></label>
          <label>希望ロール<select data-preference="role" data-player-id="${esc(player.id)}">${selectOptions(roleOptions, player.main_role)}</select></label>
        </div>
      </div>`;
      }
    )
    .join('\n');
  const body = `
<h1>チーム分け</h1>
<p class="hint">登録済みプレイヤーを2人以上選択し、実力差を最優先に最大10候補を表示します。5人チームではレーン希望も公平性の許容帯内で考慮します。空欄の人数設定はcoreの自動決定を使用します。候補・入れ替え・対戦カードはサーバー側に保存され、リセットするまで残ります。</p>
<section class="card">
  <form id="team-form">
    <div class="team-player-list">${playerRows || '<p class="hint">登録済みプレイヤーがいません。</p>'}</div>
    <div class="team-options">
      <label>チーム数<input id="team-count" type="number" min="1" step="1" inputmode="numeric"></label>
      <label>1チームの人数<input id="team-size" type="number" min="1" step="1" inputmode="numeric"></label>
    </div>
    <button type="submit">チーム分け</button>
    <button id="team-reset" type="button" class="secondary">リセット</button>
    <span id="team-status" role="status"></span>
  </form>
</section>
<section class="card" id="team-results" aria-live="polite">
  <p class="hint">結果がここに表示されます。</p>
</section>
<script type="module" src="/js/team-page.js"></script>`;
  return layout({ title: 'Teams', body });
}

const ROLE_LABELS = {
  Attacker: 'Attacker',
  Speedster: 'Speedster',
  'All-Rounder': 'All-Rounder',
  Defender: 'Defender',
  Supporter: 'Supporter',
};

/**
 * v2 rank表示: Ultra系「Ultra Class 5」、Master/Legend「Master 527 MP」。
 * structured sub-fields(rank_class/rank_points)が無ければlegacy rank文字列をそのまま返す。
 * @param {{rank?: string|null, rankClass?: number|string|null, rankPoints?: number|null}|null} [stats]
 * @returns {string|null} rank未登録時はnull
 */
export function formatRankV2(stats) {
  const rank = stats?.rank;
  if (!rank) return null;
  if (rank === 'Master' || rank === 'Legend') {
    const rawPoints = stats.rankPoints ?? stats.rating;
    if (rawPoints !== null && rawPoints !== undefined && String(rawPoints).trim() !== '') {
      const points = Number(rawPoints);
      if (Number.isInteger(points)) return `${rank} ${points.toLocaleString('en-US')} MP`;
    }
    return rank;
  }
  const rawClass = stats.rankClass;
  if (rawClass !== null && rawClass !== undefined && String(rawClass).trim() !== '') {
    const klass = Number(rawClass);
    if (Number.isInteger(klass) && klass >= 1 && klass <= 5) return `${rank} Class ${klass}`;
  }
  return rank;
}

/**
 * GET /players/:id - player detail with external stats history and rating.
 */
export function renderPlayerDetailPage(profile, history) {
  if (!profile) {
    return layout({
      title: 'Not found',
      body: '<h1>プレイヤーが見つかりません</h1><p><a href="/players">一覧へ戻る</a></p>',
    });
  }
  const { identity, externalStats, unitexRating } = profile;
  const seasonRows = (externalStats?.seasonPokemon ?? [])
    .map((row) => `<tr>
      <td class="numeric">${formatNumber(row.slot)}</td>
      <td><strong>${esc(row.pokemonName ?? '未登録')}</strong></td>
      <td class="numeric">${formatNumber(row.games)}</td>
      <td class="numeric">${esc(percent(row.winRate))}</td>
    </tr>`)
    .join('');
  const matchRows = (externalStats?.matchHistory ?? [])
    .map((row) => `<article class="history-card">
      <header><strong>${esc(row.relativeTime ?? `履歴 ${row.index ?? ''}`)}</strong>${row.badge ? `<span class="badge neutral">${esc(row.badge)}</span>` : ''}</header>
      <p>${esc([row.map, row.mode, row.level == null ? null : `Lv.${row.level}`].filter(Boolean).join(' / ') || '試合情報なし')}</p>
      <dl class="history-stats">
        <div><dt>上段値</dt><dd>${formatNumber(row.topValue)}</dd></div><div><dt>下段値</dt><dd>${formatNumber(row.bottomValue)}</dd></div>
        <div><dt>KO</dt><dd>${formatNumber(row.ko)}</dd></div><div><dt>Assist</dt><dd>${formatNumber(row.assist)}</dd></div>
        <div><dt>与ダメージ</dt><dd>${esc(row.damage ?? '-')} ${row.damagePct != null ? `<small>${esc(row.damagePct)}</small>` : ''}</dd></div>
        <div><dt>被ダメージ</dt><dd>${esc(row.damageTaken ?? '-')} ${row.damageTakenPct != null ? `<small>${esc(row.damageTakenPct)}</small>` : ''}</dd></div>
        <div><dt>回復</dt><dd>${esc(row.healing ?? '-')} ${row.healingPct != null ? `<small>${esc(row.healingPct)}</small>` : ''}</dd></div>
      </dl>
    </article>`)
    .join('');
  const statRows = [...history]
    .reverse()
    .map(
      (s) => `<tr>
      <td><time datetime="${esc(s.observed_at)}" title="${esc(s.observed_at)}">${esc(formatDateTime(s.observed_at))}</time></td>
      <td>${rankBadge({ rank: s.rank, rankClass: s.rank_class, rankPoints: s.rank_points, rating: s.rating })}</td>
      <td>${rankBadge({ rank: s.peak_rank, rankClass: s.peak_rank_class, rankPoints: s.peak_rank_points })}</td>
      <td class="numeric">${esc(percent(s.win_rate))}</td>
      <td class="numeric">${formatNumber(s.battles)}</td>
      <td>${esc(sourceLabel(s.source))}</td>
    </tr>`
    )
    .join('\n');

  const body = `
<div class="row page-heading"><div><h1>${esc(identity.uniteName)}</h1><p class="hint">${identity.mainRole ? esc(ROLE_LABELS[identity.mainRole] ?? identity.mainRole) : 'メインロール未設定'} ・ ${identity.discordUserId ? 'Discord連携済み' : 'Discord未連携'}</p></div><div class="form-actions"><a class="button-link" href="/players/${identity.id}/edit">編集</a><a class="button-link danger" href="/players/${identity.id}/delete">削除</a></div></div>
<section class="profile-highlights">
  <div class="stat-highlight"><span>現在ランク</span>${rankBadge(externalStats)}</div>
  <div class="stat-highlight"><span>最高ランク</span>${rankBadge({ rank: externalStats?.peakRank, rankClass: externalStats?.peakRankClass, rankPoints: externalStats?.peakRankPoints })}</div>
  <div class="stat-highlight"><span>UniteX Rate</span><strong class="rate">${formatNumber(unitexRating.displayRate)}</strong></div>
  <div class="stat-highlight"><span>勝率 / 総試合数</span><strong>${esc(percent(externalStats?.winRate))} / ${formatNumber(externalStats?.battles)}</strong></div>
</section>
<div class="grid two">
  <section class="card"><h2>プレイヤー情報</h2><dl class="kv">
    <dt>ギルド</dt><dd>${esc(externalStats?.guild ?? '-')}</dd><dt>お気に入りPokémon</dt><dd>${esc(externalStats?.favoritePokemon ?? '-')}</dd>
    <dt>メインロール</dt><dd>${esc(identity.mainRole ? ROLE_LABELS[identity.mainRole] ?? identity.mainRole : '-')}</dd>
    <dt>最新取得日時</dt><dd>${externalStats ? `<time datetime="${esc(externalStats.observedAt)}" title="${esc(externalStats.observedAt)}">${esc(formatDateTime(externalStats.observedAt))}</time>` : '-'}</dd>
  </dl></section>
  <section class="card"><h2>UniteX Rating</h2><dl class="kv">
    <dt>UniteX Rate</dt><dd class="rate">${formatNumber(unitexRating.displayRate)}</dd><dt>信頼度</dt><dd>${esc(unitexRating.confidence)}</dd>
    <dt>記録試合数</dt><dd>${formatNumber(unitexRating.games)}</dd><dt>μ / σ</dt><dd>${esc(Number(unitexRating.mu.toFixed(2)))} / ${esc(Number(unitexRating.sigma.toFixed(2)))}</dd>
  </dl><p class="hint">実際の勝敗を記録するとRatingと信頼度が更新されます。</p></section>
</div>
<section class="card"><h2>詳細戦績</h2><dl class="stat-grid">
  <div><dt>勝利</dt><dd>${formatNumber(externalStats?.wins)}</dd></div><div><dt>敗北</dt><dd>${formatNumber(externalStats?.losses)}</dd></div>
  <div><dt>MVP率</dt><dd>${esc(percent(externalStats?.mvpRate))}</dd></div><div><dt>MVP回数</dt><dd>${formatNumber(externalStats?.mvps)}</dd></div>
  <div><dt>KO</dt><dd>${formatNumber(externalStats?.knockouts)}</dd></div><div><dt>スコア</dt><dd>${formatNumber(externalStats?.score)}</dd></div>
  <div><dt>連勝</dt><dd>${formatNumber(externalStats?.streakCurrent)}</dd></div><div><dt>連敗</dt><dd>${formatNumber(externalStats?.streakLoss)}</dd></div><div><dt>最高連勝</dt><dd>${formatNumber(externalStats?.streakBest)}</dd></div>
</dl></section>
${seasonRows ? `<section class="card"><h2>シーズンPokémon</h2><div class="preview-scroll"><table class="table compact-table"><thead><tr><th>#</th><th>Pokémon</th><th>試合数</th><th>勝率</th></tr></thead><tbody>${seasonRows}</tbody></table></div></section>` : ''}
${matchRows ? `<section class="card"><h2>直近の試合履歴</h2><div class="history-list">${matchRows}</div></section>` : ''}
<section class="card table-card"><h2>データ取得履歴 <span class="heading-count">${history.length}件</span></h2>
  ${statRows ? `<div class="preview-scroll"><table class="table"><thead><tr><th>取得日時</th><th>現在ランク</th><th>最高ランク</th><th>勝率</th><th>総試合数</th><th>取得方法</th></tr></thead><tbody>${statRows}</tbody></table></div>` : '<p class="empty-state">外部データはまだ登録されていません。</p>'}
</section>`;
  return layout({ title: identity.uniteName, body });
}
