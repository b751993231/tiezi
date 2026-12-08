// Regression test for "copied on the phone, but the desktop only
// received it after switching away and back": a sync requested while
// another sync is still running must queue one more pass, not be
// dropped — the running pass started before the fresh capture was
// upserted and cannot publish it.
// Run: node --experimental-transform-types --import ./tests/register.mjs tests/sync-gate.test.mts
import assert from 'node:assert/strict';
import { SyncGate } from '../src/state/syncGate.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

// The capture flow: pass 1 is in flight (held open); while it runs, a
// fresh item lands in the store and the follow-up pass is requested.
// The follow-up pass must run, must publish the fresh item, and the
// follow-up caller must stay blocked until that pass has finished
// (the capture upsert relies on the same drain promise).
{
  const gate = new SyncGate();
  const store: string[] = [];
  const published: string[][] = [];
  const hold1 = deferred();
  const hold2 = deferred();
  let passes = 0;
  const task = async () => {
    passes += 1;
    const snapshot = [...store]; // a pass publishes the store as of its start
    if (passes === 1) await hold1.promise;
    if (passes === 2) await hold2.promise;
    published.push(snapshot);
  };

  const first = gate.run(task);
  await until(() => passes === 1, 'first pass started');

  store.push('fresh-copy');
  let followUpResolved = false;
  const followUp = gate.run(task).then(() => {
    followUpResolved = true;
  });

  hold1.resolve();
  await until(() => passes === 2, 'queued pass started');
  assert.equal(followUpResolved, false, 'follow-up caller unblocked before its pass finished');
  assert.equal(gate.isRunning, true);

  hold2.resolve();
  await followUp;
  await first;
  assert.equal(followUpResolved, true);
  assert.equal(passes, 2, 'exactly one queued pass');
  assert.deepEqual(published[0], [], 'first pass started before the capture landed');
  assert.deepEqual(published[1], ['fresh-copy'], 'queued pass published the fresh capture');
  assert.equal(gate.isRunning, false);
}

// No concurrent request: exactly one pass.
{
  const gate = new SyncGate();
  let passes = 0;
  await gate.run(async () => {
    passes += 1;
  });
  assert.equal(passes, 1);
}

// A request during the queued pass queues one more pass.
{
  const gate = new SyncGate();
  const hold = deferred();
  let passes = 0;
  const task = async () => {
    passes += 1;
    if (passes <= 2) await hold.promise;
  };
  const first = gate.run(task);
  await until(() => passes === 1, 'pass 1 started');
  const second = gate.run(task);
  hold.resolve();
  await until(() => passes === 2, 'pass 2 started');
  const third = gate.run(task);
  await Promise.all([first, second, third]);
  assert.equal(passes, 3);
}

// A throwing task rejects its caller but does not wedge the gate.
{
  const gate = new SyncGate();
  await assert.rejects(
    gate.run(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(gate.isRunning, false);
  let ran = false;
  await gate.run(async () => {
    ran = true;
  });
  assert.equal(ran, true);
}

console.log('sync-gate: all scenarios passed');
