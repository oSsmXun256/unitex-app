import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearTeamBuilderState,
  readTeamBuilderState,
  writeTeamBuilderState,
} from '../core/team-state-store.js';

function validState() {
  return {
    version: 1,
    updatedAt: null,
    form: { playerIds: [1, 2], preferences: {} },
    candidates: [{ teams: [{ name: 'Team A', players: [{ id: 1 }] }, { name: 'Team B', players: [{ id: 2 }] }] }],
    pairingsByCandidate: [[[0, 1]]],
  };
}

test('Team Builder stateは指定pathへ保存・再読込でき、壊れたJSONを初期化せず報告する', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unitex-team-state-'));
  const statePath = path.join(directory, 'state.json');
  try {
    const saved = writeTeamBuilderState(validState(), statePath);
    assert.equal(saved.candidates.length, 1);
    assert.equal(readTeamBuilderState(statePath).candidates[0].teams[0].players[0].id, 1);

    fs.writeFileSync(statePath, '{broken', 'utf8');
    assert.throws(
      () => readTeamBuilderState(statePath),
      (error) => error.status === 500 && /壊れています/.test(error.message)
    );
    assert.equal(fs.existsSync(statePath), true);
    assert.deepEqual(clearTeamBuilderState(statePath).candidates, []);
    assert.equal(fs.existsSync(statePath), false);

    assert.throws(() => writeTeamBuilderState({
      ...validState(),
      candidates: [{
        teams: [{ players: [{ id: 1 }, { id: 1 }] }, { players: [{ id: 2 }] }],
      }],
    }, statePath), /壊れています/);
    assert.throws(() => writeTeamBuilderState({
      ...validState(),
      pairingsByCandidate: [[[0, 1], [0, 1]]],
    }, statePath), /壊れています/);
    assert.throws(() => writeTeamBuilderState({
      ...validState(),
      candidates: [{ teams: [{ players: [{ id: 1 }, { id: 2 }] }] }],
      pairingsByCandidate: [[]],
    }, statePath), /壊れています/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
