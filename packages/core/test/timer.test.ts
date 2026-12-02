import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CancelledError, openCall, untilEnded, type Clock } from '@midnight-ntwrk/mn-passport-core';

const heldClock = (): Clock & { pending(): number } => {
  const timers = new Set<number>();
  let next = 0;
  return {
    pending: () => timers.size,
    now: () => 0,
    setTimeout: () => (timers.add(next), next++),
    clearTimeout: (id) => void timers.delete(id as number),
  };
};

test('close clears the deadline timer and the caller listener', () => {
  let listeners = 0;
  const signal = {
    aborted: false,
    addEventListener: () => {
      listeners++;
    },
    removeEventListener: () => {
      listeners--;
    },
  };
  const clock = heldClock();
  const call = openCall(signal, 1000, clock);
  assert.equal(listeners, 1);
  call.close();
  assert.equal(listeners, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(call.signal.aborted, true);
});

test('close rejects work still in flight with CancelledError, never with undefined', async () => {
  const call = openCall(undefined, 1000, heldClock());
  const pending = untilEnded(call, () => new Promise<never>(() => {}));
  call.close();
  await assert.rejects(pending, (error) => error instanceof CancelledError);
});

test('a timeout that a host timer cannot hold throws RangeError', () => {
  for (const timeoutMs of [Infinity, Number.NaN, -1, 1.5, 2 ** 31]) {
    assert.throws(() => openCall(undefined, timeoutMs), RangeError, String(timeoutMs));
  }
});
