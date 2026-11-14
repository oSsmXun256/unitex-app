import { getPlayer } from './player-service.js';
import { sanitizeDiscordError } from './discord-voice.js';

function requestError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function serviceError(message) {
  const error = new Error(message);
  error.status = 503;
  return error;
}

function isNotFound(error) {
  return Number(error?.status ?? error?.statusCode) === 404;
}

/** Validate dynamic match teams and the explicitly selected, disjoint pairings. */
export function validateTemporaryMatchRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw requestError('試合開始の入力が不正です');
  }
  const unknown = Object.keys(body).find((key) => key !== 'teams' && key !== 'pairings');
  if (unknown) throw requestError(`${unknown}はサーバー側で決定するため指定できません`);
  if (!Array.isArray(body.teams) || body.teams.length < 2) {
    throw requestError('試合開始には2チーム以上が必要です');
  }
  const teams = body.teams.map((team, teamIndex) => {
    if (!Array.isArray(team) || team.length === 0) {
      throw requestError(`Team ${teamIndex + 1} は1人以上必要です`);
    }
    return team.map((playerId) => {
      if (!Number.isSafeInteger(playerId) || playerId < 1) {
        throw requestError('playerIdは正整数で指定してください');
      }
      return playerId;
    });
  });
  if (!Array.isArray(body.pairings) || body.pairings.length === 0) {
    throw requestError('開始するTeamの組み合わせを1つ以上選択してください');
  }
  const pairedTeams = new Set();
  const pairings = body.pairings.map((pair) => {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !pair.every((index) => Number.isSafeInteger(index))
    ) {
      throw requestError('pairingsは異なるTeam index 2つの配列で指定してください');
    }
    const [left, right] = pair;
    if (left < 0 || right < 0 || left >= teams.length || right >= teams.length || left === right) {
      throw requestError('pairingsのTeam indexが不正です');
    }
    if (pairedTeams.has(left) || pairedTeams.has(right)) {
      throw requestError('1つのTeamを複数の試合に割り当てることはできません');
    }
    pairedTeams.add(left);
    pairedTeams.add(right);
    return [left, right];
  });
  const selectedPlayerIds = pairings.flatMap(([left, right]) => [
    ...teams[left],
    ...teams[right],
  ]);
  if (new Set(selectedPlayerIds).size !== selectedPlayerIds.length) {
    throw requestError('選択したTeam間でplayerIdが重複しています');
  }
  return { teams, pairings };
}

function voiceMoverError(voiceMover) {
  if (
    !voiceMover ||
    typeof voiceMover.getVoiceState !== 'function' ||
    typeof voiceMover.createTeamChannel !== 'function' ||
    typeof voiceMover.moveMember !== 'function' ||
    typeof voiceMover.deleteChannel !== 'function' ||
    typeof voiceMover.lobbyChannelId !== 'string'
  ) {
    throw serviceError('Discord一時VC機能が設定されていません');
  }
}

function channelId(channel) {
  const id = typeof channel === 'string' ? channel : channel?.id;
  if (!id) throw new Error('Discordが作成したVCのIDを取得できません');
  return String(id);
}

function channelLabel(channel, fallback) {
  const name = typeof channel === 'object' ? channel?.name : null;
  return typeof name === 'string' && name ? name : fallback;
}

function addFailure(result, match, failure) {
  result.failed.push(failure);
  if (match) match.failed.push(failure);
}

async function deleteCreatedChannel(voiceMover, result, match, created) {
  try {
    await voiceMover.deleteChannel(created.id);
    created.deleted = true;
  } catch (error) {
    if (isNotFound(error)) {
      created.deleted = true;
      return;
    }
    addFailure(result, match, {
      team: created.team,
      stage: 'cleanup',
      channelId: created.id,
      error: sanitizeDiscordError(error),
    });
  }
}

/**
 * Create one temporary VC per selected team, then move currently-lobbying
 * linked players into their match VC. Pairings are disjoint, so several
 * matches can start from one candidate at once.
 */
export async function startTemporaryMatches(db, body, voiceMover) {
  const { teams, pairings } = validateTemporaryMatchRequest(body);
  const selectedTeamIndexes = new Set(pairings.flat());
  voiceMoverError(voiceMover);

  const entries = [];
  const discordIds = new Set();
  for (let teamIndex = 0; teamIndex < teams.length; teamIndex += 1) {
    if (!selectedTeamIndexes.has(teamIndex)) continue;
    for (const playerId of teams[teamIndex]) {
      const player = getPlayer(db, playerId);
      if (!player) throw requestError(`プレイヤーが見つかりません(id=${playerId})`);
      const discordUserId = player.discord_user_id;
      if (discordUserId) {
        if (discordIds.has(discordUserId)) {
          throw requestError(`Discord連携先が重複しています(id=${playerId})`);
        }
        discordIds.add(discordUserId);
      }
      entries.push({ player, playerId, teamIndex, discordUserId });
    }
  }

  const result = { ok: true, matches: [], moved: [], skipped: [], failed: [] };
  const eligible = new Map();
  for (const entry of entries) {
    if (!entry.discordUserId) {
      result.skipped.push({
        playerId: entry.playerId,
        playerName: entry.player.unite_name,
        team: entry.teamIndex + 1,
        reason: 'unlinked',
      });
      continue;
    }
    let voiceState;
    try {
      voiceState = await voiceMover.getVoiceState(entry.discordUserId);
    } catch (error) {
      if (isNotFound(error)) {
        voiceState = null;
      } else {
        result.failed.push({
          playerId: entry.playerId,
          playerName: entry.player.unite_name,
          team: entry.teamIndex + 1,
          stage: 'preflight',
          error: sanitizeDiscordError(error),
        });
        continue;
      }
    }
    if (!voiceState || voiceState.channel_id !== voiceMover.lobbyChannelId) {
      result.skipped.push({
        playerId: entry.playerId,
        playerName: entry.player.unite_name,
        team: entry.teamIndex + 1,
        reason: 'not-in-lobby',
      });
      continue;
    }
    eligible.set(entry.playerId, entry);
  }

  for (let matchIndex = 0; matchIndex < pairings.length; matchIndex += 1) {
    const pairing = pairings[matchIndex];
    const match = {
      match: matchIndex + 1,
      pairing,
      channels: [],
      moved: [],
      skipped: [],
      failed: [],
    };
    result.matches.push(match);
    const created = [];
    let createFailed = false;
    for (const teamIndex of pairing) {
      const fallbackName = `UniteX Match ${matchIndex + 1} Team ${teamIndex + 1}`;
      try {
        const channel = await voiceMover.createTeamChannel(fallbackName);
        const id = channelId(channel);
        const createdChannel = {
          id,
          name: channelLabel(channel, fallbackName),
          team: teamIndex + 1,
          moved: 0,
          deleted: false,
        };
        created.push(createdChannel);
        match.channels.push(createdChannel);
      } catch (error) {
        createFailed = true;
        addFailure(result, match, {
          team: teamIndex + 1,
          stage: 'create',
          error: sanitizeDiscordError(error),
        });
        break;
      }
    }
    if (createFailed) {
      for (const createdChannel of created) {
        await deleteCreatedChannel(voiceMover, result, match, createdChannel);
      }
      continue;
    }

    for (let teamPosition = 0; teamPosition < pairing.length; teamPosition += 1) {
      const teamIndex = pairing[teamPosition];
      const targetChannel = created[teamPosition];
      for (const entry of entries.filter(
        (candidate) => candidate.teamIndex === teamIndex && eligible.has(candidate.playerId)
      )) {
        // Re-read immediately before the write; the batch preflight above is
        // only a complete snapshot and can become stale between members.
        let voiceState;
        try {
          voiceState = await voiceMover.getVoiceState(entry.discordUserId);
        } catch (error) {
          if (isNotFound(error)) {
            voiceState = null;
          } else {
            addFailure(result, match, {
              playerId: entry.playerId,
              playerName: entry.player.unite_name,
              team: teamIndex + 1,
              stage: 'preflight',
              error: sanitizeDiscordError(error),
            });
            continue;
          }
        }
        if (!voiceState || voiceState.channel_id !== voiceMover.lobbyChannelId) {
          const skipped = {
            playerId: entry.playerId,
            playerName: entry.player.unite_name,
            team: teamIndex + 1,
            reason: 'not-in-lobby',
          };
          result.skipped.push(skipped);
          match.skipped.push(skipped);
          continue;
        }
        try {
          await voiceMover.moveMember(entry.discordUserId, targetChannel.id);
          targetChannel.moved += 1;
          const moved = {
            playerId: entry.playerId,
            playerName: entry.player.unite_name,
            team: teamIndex + 1,
            match: matchIndex + 1,
            channelId: targetChannel.id,
          };
          result.moved.push(moved);
          match.moved.push(moved);
        } catch (error) {
          addFailure(result, match, {
            playerId: entry.playerId,
            playerName: entry.player.unite_name,
            team: teamIndex + 1,
            stage: 'move',
            error: sanitizeDiscordError(error),
          });
        }
      }
    }

    for (const createdChannel of created) {
      if (createdChannel.moved === 0) {
        await deleteCreatedChannel(voiceMover, result, match, createdChannel);
      }
    }
  }
  result.ok = result.failed.length === 0;
  return result;
}
