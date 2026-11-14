/* Vanilla local team-builder page. State lives on the UniteX server. */
(() => {
  if (typeof document === 'undefined') return;
  const form = document.getElementById('team-form');
  const results = document.getElementById('team-results');
  const status = document.getElementById('team-status');
  const reset = document.getElementById('team-reset');
  if (!form || !results || !status) return;

  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));

  const laneLabels = { top: 'Top', central: 'Central', bottom: 'Bottom' };
  const laneOrder = { top: 0, central: 1, bottom: 2 };
  const laneMatchLabels = { first: '第1希望', second: '第2希望', open: 'おまかせ', other: '希望外' };
  let candidates = [];
  let pairingsByCandidate = [];
  let saveChain = Promise.resolve();
  let saveGeneration = 0;
  const predictionSerial = new Map();

  function setStatus(message, className = '') {
    status.className = className;
    status.textContent = message;
  }

  function markStateChanged() {
    saveGeneration += 1;
  }

  function currentFormState() {
    const playerIds = [...form.querySelectorAll('input[name="playerId"]:checked')]
      .map((input) => Number(input.value));
    const preferences = {};
    for (const playerId of playerIds) {
      const fields = [...form.querySelectorAll(`[data-player-id="${playerId}"]`)]
        .reduce((result, element) => {
          result[element.dataset.preference] = element.value;
          return result;
        }, {});
      preferences[playerId] = {
        firstLane: fields.firstLane ?? '',
        secondLane: fields.secondLane ?? '',
        role: fields.role ?? '',
      };
    }
    const value = { playerIds, preferences };
    const teamCount = form.querySelector('#team-count')?.value.trim();
    const teamSize = form.querySelector('#team-size')?.value.trim();
    if (teamCount) value.teamCount = Number(teamCount);
    if (teamSize) value.teamSize = Number(teamSize);
    return value;
  }

  function applyFormState(value) {
    if (!value || typeof value !== 'object') return;
    const selected = new Set(Array.isArray(value.playerIds) ? value.playerIds.map(Number) : []);
    for (const input of form.querySelectorAll('input[name="playerId"]')) {
      input.checked = selected.has(Number(input.value));
    }
    for (const field of ['teamCount', 'teamSize']) {
      const element = form.querySelector(`#${field.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`);
      if (element) element.value = value[field] ?? '';
    }
    const preferencesByPlayer = value.preferences && typeof value.preferences === 'object' && !Array.isArray(value.preferences)
      ? value.preferences
      : {};
    for (const [rawPlayerId, preferences] of Object.entries(preferencesByPlayer)) {
      const playerId = Number(rawPlayerId);
      if (!Number.isSafeInteger(playerId) || playerId < 1) continue;
      for (const field of ['firstLane', 'secondLane', 'role']) {
        const fieldValue = preferences && typeof preferences === 'object' && !Array.isArray(preferences)
          ? preferences[field]
          : undefined;
        const element = form.querySelector(`[data-player-id="${playerId}"][data-preference="${field}"]`);
        if (element) element.value = fieldValue ?? '';
      }
    }
  }

  function defaultPairings(teamCount) {
    const result = [];
    for (let index = 0; index + 1 < teamCount; index += 2) result.push([index, index + 1]);
    return result;
  }

  function normalizedPairings(index, teamCount) {
    const raw = pairingsByCandidate[index];
    if (!Array.isArray(raw)) {
      const defaults = defaultPairings(teamCount);
      pairingsByCandidate[index] = defaults;
      return defaults;
    }
    const seen = new Set();
    const usedTeams = new Set();
    const normalizedPairingList = raw.filter((pair) => {
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      const a = Number(pair[0]);
      const b = Number(pair[1]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a >= teamCount || b >= teamCount || a === b) return false;
      const normalized = [Math.min(a, b), Math.max(a, b)];
      const key = normalized.join(':');
      if (seen.has(key)) return false;
      if (usedTeams.has(normalized[0]) || usedTeams.has(normalized[1])) return false;
      seen.add(key);
      usedTeams.add(normalized[0]);
      usedTeams.add(normalized[1]);
      pair[0] = normalized[0];
      pair[1] = normalized[1];
      return true;
    });
    pairingsByCandidate[index] = normalizedPairingList;
    return normalizedPairingList;
  }

  function stateSnapshot() {
    return {
      version: 1,
      updatedAt: null,
      form: currentFormState(),
      candidates,
      pairingsByCandidate,
    };
  }

  function persistState() {
    const snapshot = JSON.stringify(stateSnapshot());
    const generation = saveGeneration;
    saveChain = saveChain.then(async () => {
      if (generation !== saveGeneration) return;
      const response = await fetch('/api/teams/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: snapshot,
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Team Builderの状態を保存できません');
    }).catch((error) => {
      setStatus(error.message, 'status-fail');
    });
    return saveChain;
  }

  function playerEntries(team) {
    return (team.players ?? [])
      .map((player, playerIndex) => ({ player, playerIndex }))
      .sort((a, b) => {
        const laneA = laneOrder[a.player.assignedLane] ?? 99;
        const laneB = laneOrder[b.player.assignedLane] ?? 99;
        return laneA - laneB || a.playerIndex - b.playerIndex;
      });
  }

  function currentTeamAverageMu(team) {
    const players = team.players ?? [];
    if (players.length === 0) return 0;
    const total = players.reduce((sum, player) => {
      const value = Number(player.mu ?? player.strength ?? 0);
      return sum + (Number.isFinite(value) ? value : 0);
    }, 0);
    return total / players.length;
  }

  function laneMatchFor(player) {
    const lane = player.assignedLane;
    if (!lane) return null;
    if (!player.preferences?.firstLane && !player.preferences?.secondLane) return 'open';
    if (lane === player.preferences?.firstLane) return 'first';
    if (lane === player.preferences?.secondLane) return 'second';
    return 'other';
  }

  function rankMarkup(player) {
    const stats = player.externalStats ?? {};
    const rank = stats.rank;
    if (!rank) return '<span class="rank-badge rank-unknown">ランク未登録</span>';
    let label = rank;
    if (rank === 'Master' || rank === 'Legend') {
      const points = Number(stats.rankPoints);
      if (Number.isInteger(points)) label += ` ${points.toLocaleString('ja-JP')} MP`;
    } else {
      const klass = Number(stats.rankClass);
      if (Number.isInteger(klass) && klass >= 1 && klass <= 5) label += ` Class ${klass}`;
    }
    return `<span class="rank-badge rank-${escapeHtml(String(rank).toLowerCase())}">${escapeHtml(label)}</span>`;
  }

  function pairingMarkup(candidate, index) {
    const pairings = normalizedPairings(index, candidate.teams.length);
    const checked = new Set(pairings.map(([a, b]) => `${a}:${b}`));
    const options = [];
    for (let a = 0; a < candidate.teams.length; a += 1) {
      for (let b = a + 1; b < candidate.teams.length; b += 1) {
        const key = `${a}:${b}`;
        options.push(`<label class="team-pairing"><input type="checkbox" data-pair-a="${a}" data-pair-b="${b}"${checked.has(key) ? ' checked' : ''}>${escapeHtml(candidate.teams[a].name)} vs ${escapeHtml(candidate.teams[b].name)}</label>`);
      }
    }
    return `<div class="team-pairings" data-pairing-candidate="${index}"><strong>対戦カード</strong>${options.join('') || '<span class="hint">対戦可能な組み合わせがありません</span>'}</div>`;
  }

  function predictionMarkup(candidate, index) {
    const selectedPairings = new Set(
      normalizedPairings(index, candidate.teams.length)
        .map(([a, b]) => `${a}:${b}`)
    );
    const predictions = (Array.isArray(candidate.predictions) ? candidate.predictions : [])
      .filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const a = Number(item.a);
        const b = Number(item.b);
        return Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= 0 && a !== b
          && selectedPairings.has(`${Math.min(a, b)}:${Math.max(a, b)}`);
      });
    if (predictions.length === 0) return '<p class="hint team-predictions">対戦カードを選ぶと勝率予想を表示します。</p>';
    const teamNames = candidate.teams.map((team) => team.name);
    return `<div class="team-predictions"><strong>勝率予想</strong>${predictions.map((item) => `<span class="team-prediction">${escapeHtml(teamNames[item.a])} ${escapeHtml(item.winRateA)}% vs ${escapeHtml(teamNames[item.b])} ${escapeHtml(item.winRateB)}%</span>`).join('')}</div>`;
  }

  function renderCandidate(candidate, index) {
    const teamHtml = (candidate.teams ?? []).map((team, teamIndex) => {
      const players = playerEntries(team);
      return `<article class="team-result" data-drop-team="${teamIndex}">
        <h3>${escapeHtml(team.name)}</h3>
        <p class="hint">Average Rate: ${team.players.length ? Math.round(team.players.reduce((sum, player) => sum + Number(player.displayRate ?? player.strength ?? 0), 0) / team.players.length) : 0} / μ: ${currentTeamAverageMu(team).toFixed(2)}</p>
        <ul>${players.map(({ player, playerIndex }) => {
          const lane = player.assignedLane ? (laneLabels[player.assignedLane] ?? player.assignedLane) : 'おまかせ';
          const laneMatchKind = laneMatchFor(player);
          const laneMatch = laneMatchKind ? ` / ${laneMatchLabels[laneMatchKind]}` : '';
          const role = player.role ? ` / ${player.role}` : '';
          const discordName = player.discordName ? `<small class="team-player-discord-name">${escapeHtml(player.discordName)}</small>` : '';
          return `<li class="team-drop-player" draggable="true" data-drag-candidate="${index}" data-drag-team="${teamIndex}" data-drag-player="${playerIndex}"><span class="team-drag-handle" aria-hidden="true">↕</span><span class="team-player-result-name"><span>${escapeHtml(player.name)}</span>${discordName}</span>${rankMarkup(player)}<strong>${escapeHtml(player.displayRate ?? player.strength)}</strong><span class="team-player-result-meta">${escapeHtml(`${lane}${laneMatch}${role}`)}</span></li>`;
        }).join('')}</ul>
      </article>`;
    }).join('');
    return `<section class="team-candidate" data-candidate-index="${index}">
      <div class="team-candidate-header"><h2>候補 ${index + 1}</h2><button type="button" class="team-start" data-start-candidate="${index}">この候補で試合を開始</button></div>
      ${teamHtml}
      ${pairingMarkup(candidate, index)}
      ${predictionMarkup(candidate, index)}
      ${candidate.manualEdited ? '<p class="team-summary hint">手動編集後・勝率予想を参照してください</p>' : `<p class="team-summary">Fairness: ${candidate.overall?.worstPairDeviation == null ? '-' : Number(candidate.overall.worstPairDeviation).toFixed(4)} / Quality: ${candidate.quality == null ? '-' : Number(candidate.quality).toFixed(4)} / Difference: ${escapeHtml(candidate.balanceDifferencePercent)}%</p>`}
      <div class="team-start-status" role="status"></div>
    </section>`;
  }

  function renderResults() {
    if (candidates.length === 0) {
      results.innerHTML = '<p class="hint">結果がここに表示されます。</p>';
      return;
    }
    results.innerHTML = candidates.map(renderCandidate).join('');
  }

  async function refreshPrediction(index) {
    const candidate = candidates[index];
    if (!candidate) return;
    const serial = (predictionSerial.get(index) ?? 0) + 1;
    predictionSerial.set(index, serial);
    const pairings = normalizedPairings(index, candidate.teams.length);
    const teamIds = candidate.teams.map((team) => team.players.map((player) => player.id));
    pairingsByCandidate[index] = pairings;
    candidate.predictions = [];
    renderResults();
    if (pairings.length === 0) {
      await persistState();
      return;
    }
    await persistState();
    if (candidates[index] !== candidate || predictionSerial.get(index) !== serial) return;
    try {
      const response = await fetch('/api/teams/predict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          teams: teamIds,
          pairings,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? '勝率予想を計算できません');
      if (candidates[index] !== candidate || predictionSerial.get(index) !== serial) return;
      candidate.predictions = payload.predictions ?? [];
      renderResults();
      await persistState();
    } catch (error) {
      if (candidates[index] === candidate && predictionSerial.get(index) === serial) setStatus(error.message, 'status-fail');
    }
  }

  function readPairingsFromCard(card) {
    const index = Number(card.dataset.candidateIndex);
    pairingsByCandidate[index] = [...card.querySelectorAll('input[data-pair-a]:checked')]
      .map((input) => [Number(input.dataset.pairA), Number(input.dataset.pairB)]);
    return index;
  }

  async function startCandidate(index, button) {
    const candidate = candidates[index];
    const card = button.closest('.team-candidate');
    const output = card.querySelector('.team-start-status');
    const pairings = normalizedPairings(index, candidate.teams.length);
    if (pairings.length === 0) {
      output.innerHTML = '<span class="status-fail">対戦カードを1つ以上選択してください</span>';
      return;
    }
    button.disabled = true;
    output.textContent = '一時VCを作成して参加者を移動しています...';
    try {
      const response = await fetch('/api/teams/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          teams: candidate.teams.map((team) => team.players.map((player) => player.id)),
          pairings,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? '試合を開始できません');
      const moved = payload.moved?.length ?? 0;
      const skipped = payload.skipped?.length ?? 0;
      const failed = payload.failed?.length ?? 0;
      output.innerHTML = `<span class="${failed ? 'status-fail' : 'status-ok'}">試合を開始しました。移動 ${moved}人 / スキップ ${skipped}人 / 失敗 ${failed}人</span>`;
      await persistState();
    } catch (error) {
      output.innerHTML = `<span class="status-fail">${escapeHtml(error.message)}</span>`;
    } finally {
      button.disabled = false;
    }
  }

  let dragged = null;
  results.addEventListener('dragstart', (event) => {
    const element = event.target.closest('[data-drag-player]');
    if (!element) return;
    dragged = {
      candidate: Number(element.dataset.dragCandidate),
      team: Number(element.dataset.dragTeam),
      player: Number(element.dataset.dragPlayer),
    };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', 'team-player');
  });
  results.addEventListener('dragend', () => {
    dragged = null;
  });
  results.addEventListener('dragover', (event) => {
    if (event.target.closest('[data-drag-player]')) event.preventDefault();
  });
  results.addEventListener('drop', async (event) => {
    const target = event.target.closest('[data-drag-player]');
    if (!target || !dragged) return;
    event.preventDefault();
    const destination = {
      candidate: Number(target.dataset.dragCandidate),
      team: Number(target.dataset.dragTeam),
      player: Number(target.dataset.dragPlayer),
    };
    if (destination.candidate !== dragged.candidate || (destination.team === dragged.team && destination.player === dragged.player)) return;
    markStateChanged();
    const candidate = candidates[dragged.candidate];
    const sourcePlayers = candidate.teams[dragged.team].players;
    const destinationPlayers = candidate.teams[destination.team].players;
    const sourcePlayer = sourcePlayers[dragged.player];
    const destinationPlayer = destinationPlayers[destination.player];
    const sourceLane = sourcePlayer.assignedLane ?? null;
    sourcePlayer.assignedLane = destinationPlayer.assignedLane ?? null;
    destinationPlayer.assignedLane = sourceLane;
    [sourcePlayers[dragged.player], destinationPlayers[destination.player]] = [destinationPlayer, sourcePlayer];
    candidate.manualEdited = true;
    dragged = null;
    setStatus('入れ替えを保存しています...');
    await refreshPrediction(destination.candidate);
    setStatus('入れ替えました', 'status-ok');
  });

  results.addEventListener('change', async (event) => {
    if (!event.target.matches('input[data-pair-a]')) return;
    const card = event.target.closest('.team-candidate');
    if (event.target.checked) {
      const a = event.target.dataset.pairA;
      const b = event.target.dataset.pairB;
      for (const input of card.querySelectorAll('input[data-pair-a]:checked')) {
        if (input !== event.target && (input.dataset.pairA === a || input.dataset.pairA === b || input.dataset.pairB === a || input.dataset.pairB === b)) {
          input.checked = false;
        }
      }
    }
    markStateChanged();
    const index = readPairingsFromCard(card);
    await refreshPrediction(index);
  });
  results.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-start-candidate]');
    if (button) startCandidate(Number(button.dataset.startCandidate), button);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setStatus('計算中...');
    markStateChanged();
    const submitGeneration = saveGeneration;
    predictionSerial.clear();
    const body = currentFormState();
    try {
      const response = await fetch('/api/teams/balance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'チーム分けに失敗しました');
      if (saveGeneration !== submitGeneration) return;
      candidates = payload.candidates?.length ? payload.candidates : [payload];
      pairingsByCandidate = candidates.map((candidate) => defaultPairings(candidate.teams.length));
      renderResults();
      await Promise.all(candidates.map((_, index) => refreshPrediction(index)));
      setStatus(`${candidates.length}候補を作成しました`, 'status-ok');
    } catch (error) {
      if (saveGeneration !== submitGeneration) return;
      void persistState();
      results.innerHTML = `<p class="status-fail">${escapeHtml(error.message)}</p>`;
      setStatus('失敗', 'status-fail');
    }
  });

  form.addEventListener('change', () => {
    markStateChanged();
    setStatus('条件を変更しました。再計算してください');
    void persistState();
  });

  reset?.addEventListener('click', async () => {
    if (typeof window.confirm === 'function' && !window.confirm('保存したTeam Builderの候補を削除しますか？')) return;
    const generation = ++saveGeneration;
    const resetSave = saveChain.then(async () => {
      if (generation !== saveGeneration) return false;
      const response = await fetch('/api/teams/state', { method: 'DELETE' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'リセットできません');
      return true;
    });
    saveChain = resetSave.catch((error) => {
      setStatus(error.message, 'status-fail');
      return false;
    });
    try {
      if (!await saveChain) return;
      saveGeneration += 1;
      candidates = [];
      pairingsByCandidate = [];
      predictionSerial.clear();
      form.reset();
      for (const input of form.querySelectorAll('input[name="playerId"]')) input.checked = false;
      renderResults();
      setStatus('リセットしました', 'status-ok');
    } catch (error) {
      setStatus(error.message, 'status-fail');
    }
  });

  fetch('/api/teams/state')
    .then(async (response) => {
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? '保存状態を読み込めません');
      if (saveGeneration !== 0) return;
      applyFormState(payload.form);
      candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
      pairingsByCandidate = Array.isArray(payload.pairingsByCandidate) ? payload.pairingsByCandidate : [];
      renderResults();
      if (candidates.length > 0) setStatus('保存した候補を復元しました', 'status-ok');
    })
    .catch((error) => {
      if (saveGeneration !== 0) return;
      results.innerHTML = `<p class="status-fail">${escapeHtml(error.message)}</p>`;
      setStatus('保存状態を読み込めません', 'status-fail');
    });
})();
