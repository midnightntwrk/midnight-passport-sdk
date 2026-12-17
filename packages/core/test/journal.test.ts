import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PaymentJournalFormatError,
  createCoinStore,
  finishedPayments,
  loadPaymentJournal,
  pendingPayments,
  replayJournal,
  type PaymentIntent,
} from '@midnight-ntwrk/mn-passport-core';
import { memoryStore } from './memory-store.js';

const scope = { network: 'undeployed', address: 'ab'.repeat(32) };
const color = new Uint8Array(32).fill(9);
const input = { nonce: new Uint8Array(32).fill(1), color, value: 50n, mtIndex: 4n };
const change = { nonce: new Uint8Array(32).fill(2), color, value: 30n };
const shielded: PaymentIntent = {
  kind: 'shielded',
  color,
  amount: 20n,
  recipient: 'mn_shield-addr_undeployed1xyz',
  input,
};

test('a send is pending from its intent until it ends, then only finished, across reloads', async () => {
  const local = memoryStore();
  let now = 1_000;
  const journal = await loadPaymentJournal(local, scope, () => now);
  assert.deepEqual(await pendingPayments(local, scope), []);
  const { id } = await journal.begin(shielded);
  const steps = async () => (await pendingPayments(local, scope)).map((p) => p.step);
  assert.deepEqual(await steps(), ['intent']);
  await journal.attempt(id, { id: 'aa', deadline: 9_000, change });
  assert.deepEqual(await steps(), ['sent']);
  assert.deepEqual((await pendingPayments(local, scope))[0]?.transactionIds, ['aa']);
  await journal.landed(id, 'aa', 7n);
  await journal.sealed(id, new Uint8Array(192).fill(5));
  assert.deepEqual(await steps(), ['change-sealed']);
  await journal.appendAttempt(id, { id: 'bb', deadline: 9_000 });
  assert.deepEqual(await steps(), ['append-sent']);
  now = 2_000;
  await journal.finish(id, 'sent');
  assert.deepEqual(await pendingPayments(local, scope), []);
  const [done] = await finishedPayments(local, scope);
  assert.deepEqual(
    done && [done.outcome, done.transactionIds, done.amount, done.startedAt, done.finishedAt],
    ['sent', ['aa', 'bb'], 20n, 1_000, 2_000],
  );
});

test('a second send cannot begin while one is open', async () => {
  const journal = await loadPaymentJournal(memoryStore(), scope);
  const { id } = await journal.begin(shielded);
  assert.equal(journal.open()?.id, id);
  await assert.rejects(journal.begin(shielded), { _tag: 'PaymentPendingError' });
  await journal.finish(id, 'refused');
  assert.equal(journal.open(), undefined);
});

test('replay spends the input and holds the change, and gives the same store twice', async () => {
  const journal = await loadPaymentJournal(memoryStore(), scope);
  const first = await journal.begin(shielded);
  await journal.attempt(first.id, { id: 'aa', deadline: 1, change });
  await journal.landed(first.id, 'aa', 7n);
  await journal.finish(first.id, 'sent');
  // The second send spends the first one's change.
  const second = await journal.begin({
    ...shielded,
    input: { ...change, mtIndex: 7n },
    amount: 30n,
  });
  await journal.attempt(second.id, { id: 'cc', deadline: 1, change: undefined });
  await journal.landed(second.id, 'cc', undefined);

  const store = createCoinStore();
  store.hold(input, 4n);
  replayJournal(journal, store);
  const once = store.serialize();
  replayJournal(journal, store);
  assert.deepEqual(store.serialize(), once);
  assert.deepEqual(
    store.coins().map((c) => [c.value, c.state, c.mtIndex]),
    [
      [50n, 'spent', 4n],
      [30n, 'spent', 7n],
    ],
  );
});

test('a landed change must be worth what the input keeps, or the journal refuses it', async () => {
  const journal = await loadPaymentJournal(memoryStore(), scope);
  const { id } = await journal.begin(shielded);
  await assert.rejects(
    journal.attempt(id, { id: 'aa', deadline: 1, change: { ...change, value: 31n } }),
    RangeError,
  );
  await assert.rejects(
    journal.attempt(id, { id: 'aa', deadline: 1, change: undefined }),
    RangeError,
  );
});

test('a damaged or unknown journal is a typed error, never an empty list', async () => {
  for (const text of ['{', '{"version":9,"entries":[]}', '{"version":1,"entries":[{"id":1}]}']) {
    const local = memoryStore();
    local.entries.set(`journal:${scope.network}:${scope.address}`, new TextEncoder().encode(text));
    await assert.rejects(pendingPayments(local, scope), PaymentJournalFormatError);
    await assert.rejects(finishedPayments(local, scope), PaymentJournalFormatError);
  }
});
