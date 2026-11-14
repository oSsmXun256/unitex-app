import test from 'node:test';
import assert from 'node:assert/strict';
import { createRevalidationCoordinator } from '../app/public/js/import-revalidate.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Drive one coordinator round the same way import-page.js does. */
async function runRound(coordinator, entries, send) {
  const ticket = coordinator.begin();
  try {
    const payload = await send(entries);
    if (!coordinator.isCurrent(ticket)) return { status: 'obsolete' };
    coordinator.applySuccess((payload.entries ?? []).map((entry) => entry.index));
    return { status: 'applied', payload };
  } catch (error) {
    if (!coordinator.isCurrent(ticket)) return { status: 'obsolete' };
    return { status: 'failed', error };
  }
}

test('revalidation失敗後はdirtyが残りregister相当のゲートが閉じたまま', async () => {
  const coordinator = createRevalidationCoordinator();
  coordinator.markDirty(0);
  coordinator.markDirty(1);
  const result = await runRound(coordinator, [{ index: 0 }, { index: 1 }], () =>
    Promise.reject(new Error('HTTP 500'))
  );
  assert.equal(result.status, 'failed');
  assert.deepEqual([...coordinator.dirty].sort(), [0, 1]);
});

test('古いresponseは新しいvalidation結果を上書きしない(A→B→B先着→A後着)', async () => {
  const coordinator = createRevalidationCoordinator();
  coordinator.markDirty(0);

  const gateA = deferred();
  const promiseA = runRound(coordinator, [{ index: 0, data: 'A' }], () => gateA.promise);

  // Edit B supersedes A before A resolves.
  coordinator.markDirty(0);
  const payloadB = { entries: [{ index: 0, ok: true }] };
  const resultB = await runRound(coordinator, [{ index: 0, data: 'B' }], () =>
    Promise.resolve(payloadB)
  );
  assert.equal(resultB.status, 'applied');

  // Late A resolves with a conflicting verdict: must be ignored.
  gateA.resolve({ entries: [{ index: 0, ok: false }] });
  const resultA = await promiseA;
  assert.equal(resultA.status, 'obsolete');
  // B already cleared the dirty flag; A must not re-dirty or alter it.
  assert.equal(coordinator.dirty.size, 0);
});

test('最新request成功時のみdirtyが解除される', async () => {
  const coordinator = createRevalidationCoordinator();
  coordinator.markDirty(3);
  const gate = deferred();
  const pending = runRound(coordinator, [{ index: 3 }], () => gate.promise);
  assert.ok(coordinator.dirty.has(3));
  gate.resolve({ entries: [{ index: 3, ok: false }] });
  const result = await pending;
  assert.equal(result.status, 'applied');
  assert.ok(!coordinator.dirty.has(3));
});

test('適用は応答に含まれたindexのみ解除する', async () => {
  const coordinator = createRevalidationCoordinator();
  coordinator.markDirty(0);
  coordinator.markDirty(1);
  const result = await runRound(coordinator, [{ index: 0 }, { index: 1 }], () =>
    Promise.resolve({ entries: [{ index: 0, ok: true }] })
  );
  assert.equal(result.status, 'applied');
  assert.ok(!coordinator.dirty.has(0));
  assert.ok(coordinator.dirty.has(1));
});

test('reset/dropはin-flightをobsolete化する', async () => {
  const coordinator = createRevalidationCoordinator();
  coordinator.markDirty(0);
  const gate = deferred();
  const pending = runRound(coordinator, [{ index: 0 }], () => gate.promise);
  coordinator.reset();
  gate.resolve({ entries: [{ index: 0, ok: true }] });
  assert.equal((await pending).status, 'obsolete');

  coordinator.markDirty(5);
  const gate2 = deferred();
  const pending2 = runRound(coordinator, [{ index: 5 }], () => gate2.promise);
  coordinator.drop(5);
  gate2.resolve({ entries: [{ index: 5, ok: true }] });
  assert.equal((await pending2).status, 'obsolete');
  assert.equal(coordinator.dirty.size, 0);
});
