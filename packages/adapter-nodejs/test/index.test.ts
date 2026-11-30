import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodePlatform } from '@midnight-ntwrk/mn-passport-adapter-nodejs';

// An empty path resolves to the working folder, and the store would write there.
test('an empty storeDir is refused', () => {
  assert.throws(() => nodePlatform({ storeDir: '' }), TypeError);
});

test('the lock runs one holder of a name at a time, and a throw releases the name', async () => {
  const { lock } = nodePlatform({ storeDir: 'unused' });
  assert.ok(lock);
  const order: string[] = [];
  const hold = (tag: string, fail = false) =>
    lock('a', async () => {
      order.push(`${tag} in`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`${tag} out`);
      if (fail) throw new Error(tag);
      return tag;
    });
  const results = await Promise.allSettled([
    hold('1', true),
    hold('2'),
    lock('b', async () => 'b'),
  ]);
  assert.deepEqual(order, ['1 in', '1 out', '2 in', '2 out']);
  assert.deepEqual(
    results.map((r) => (r.status === 'fulfilled' ? r.value : 'rejected')),
    ['rejected', '2', 'b'],
  );
});
