import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCoinStore,
  deriveInboxKey,
  finishedPayments,
  loadCoinStore,
  openInboxEntry,
  PaymentPendingError,
  pendingPayments,
  type PlatformLock,
} from '@midnight-ntwrk/mn-passport-core';
import {
  NoCoinLargeEnoughError,
  PaymentNotSpentError,
  createPayments,
  type PaymentEvent,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  ADDRESS,
  CHANGE,
  Crash,
  crashCases,
  expectedCrash,
  fakeChain,
  type FakeChainOptions,
} from './fake-chain.js';

const SHIELDED =
  'mn_shield-addr_undeployed1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rus2pgdz5wj2tf484z5642av4kh2lv93k2emfddkk7utnw4mhj7ma0cc37htx';
const UNSHIELDED = 'mn_addr_undeployed1gpq5ys6yg4rywjzfff95cn2wfag9z5jn2324v46ct9d9khzate0s38c6m6';
const color = CHANGE.color;
const input = { nonce: new Uint8Array(32).fill(1), color, value: CHANGE.value + 20n };

function funded(options: FakeChainOptions = {}, onEvent?: (e: PaymentEvent) => void) {
  const f = fakeChain(options);
  f.chain.live.set(f.id(input), 3n);
  f.chain.unshielded = 100n;
  const store = createCoinStore();
  store.hold(input, 3n);
  f.local.entries.set(`coins:${scope.network}:${scope.address}`, store.serialize());
  // Each call stands for a restart: it loads the saved store.
  const payments = async () =>
    createPayments({
      ...f.payments,
      store: await loadCoinStore(f.local, scope),
      ...(onEvent ? { onEvent } : {}),
    });
  return { ...f, input: f.payments, payments };
}

const scope = { network: 'undeployed', address: ADDRESS };
const shielded = (amount: bigint) => ({ kind: 'shielded', color, amount, to: SHIELDED }) as const;

/** The store matches the chain: the same live coins at the same positions, and nothing pending. */
async function settled(f: ReturnType<typeof funded>) {
  const store = await loadCoinStore(f.local, scope);
  const held = store.coins().filter((c) => c.state === 'held');
  assert.deepEqual(new Map(held.map((c) => [f.id(c), c.mtIndex])), f.chain.live);
  assert.deepEqual(await pendingPayments(f.local, scope), []);
  assert.equal(f.chain.inbox.length, f.chain.changes, 'one entry for each change coin');
}

test('a send with change holds it at its position, appends it once, and the change pays the next send', async () => {
  const f = funded();
  const payments = await f.payments();
  const first = await payments.pay(shielded(20n));
  assert.equal(first.changeEntry, 'appended');
  assert.deepEqual([f.chain.prompts, f.chain.txs.size], [2, 2]);
  await settled(f);
  const key = (e: Uint8Array) => deriveInboxKey(f.chain.encSecret.slice(), e);
  assert.deepEqual(await openInboxEntry(f.chain.inbox[0] ?? assert.fail(), key), CHANGE);

  const second = await payments.pay(shielded(CHANGE.value));
  assert.equal(second.changeEntry, 'none');
  assert.deepEqual([f.chain.prompts, f.chain.txs.size], [3, 3]);
  assert.equal(f.chain.live.size, 0);
  await settled(f);
});

test('a send writes the live store, so a reader of that object sees the spend at once', async () => {
  const f = funded();
  const store = await loadCoinStore(f.local, scope);
  await createPayments({ ...f.input, store }).pay(shielded(20n));
  const held = store.coins().filter((c) => c.state === 'held');
  assert.deepEqual(new Map(held.map((c) => [f.id(c), c.mtIndex])), f.chain.live);
});

test('an amount over every single coin is refused before the journal and the prompt', async () => {
  const f = funded();
  await assert.rejects(
    (await f.payments()).pay(shielded(input.value + 1n)),
    NoCoinLargeEnoughError,
  );
  assert.deepEqual([f.chain.prompts, await pendingPayments(f.local, scope)], [0, []]);
});

test('a partial success leaves the store unchanged and gives the typed result', async () => {
  const f = funded({ failAt: 1 });
  await assert.rejects(
    (await f.payments()).pay(shielded(20n)),
    (e: unknown) => e instanceof PaymentNotSpentError && e.feeCharged,
  );
  await settled(f);
  const [done] = await finishedPayments(f.local, scope);
  assert.equal(done?.outcome, 'not-spent');
  assert.equal((await loadCoinStore(f.local, scope)).select(color, 20n)?.value, input.value);
});

test('the pending read lists a send from its intent until it ends, and nothing after', async () => {
  const reads: Promise<readonly string[]>[] = [];
  const f = funded({}, (event) => {
    if (event.kind === 'step') {
      reads.push(pendingPayments(f.local, scope).then((p) => p.map((x) => x.step)));
    }
  });
  await (await f.payments()).pay(shielded(20n));
  const steps = ['intent', 'sent', 'change-sealed', 'append-sent'].map((step) => [step]);
  assert.deepEqual(await Promise.all(reads), [...steps, []]);
});

test('a stop at any write or after any landing leaves a store equal to the chain after a restart', async () => {
  const control = funded();
  await (await control.payments()).pay(shielded(20n));
  for (const options of crashCases(control.chain)) {
    const f = funded(options);
    await (await f.payments()).pay(shielded(20n)).catch(expectedCrash);
    assert.ok(f.chain.dead, JSON.stringify(options));
    f.chain.dead = false;
    assert.equal(await (await f.payments()).reconcile({ append: true }), undefined);
    await settled(f);
  }
});

test('an append that can still land is not sent again, even after one that failed', async () => {
  const f = funded({ failAt: 2, lostAt: 3 });
  assert.equal((await (await f.payments()).pay(shielded(20n))).changeEntry, 'pending');
  await assert.rejects((await f.payments()).reconcile({ append: true }), Crash);
  f.chain.dead = false;
  const prompts = f.chain.prompts;
  assert.notEqual(await (await f.payments()).reconcile({ append: true }), undefined);
  assert.equal(f.chain.prompts, prompts);
});

test('a bad address or amount is refused before the open send appends its change', async () => {
  const f = funded({ crashAfterLanding: 1 });
  await assert.rejects((await f.payments()).pay(shielded(20n)), Crash);
  f.chain.dead = false;
  const effects = () => [f.chain.prompts, f.chain.txs.size, f.chain.writes];
  const before = effects();
  const bad = { kind: 'unshielded', color, amount: 10n, to: UNSHIELDED } as const;
  await assert.rejects((await f.payments()).pay({ ...bad, to: 'not-an-address' }), {
    _tag: 'AddressError',
  });
  for (const request of [{ ...bad, amount: 1n << 128n }, { ...bad, amount: 0n }, shielded(0n)]) {
    await assert.rejects((await f.payments()).pay(request), RangeError);
  }
  assert.deepEqual(effects(), before);
});

test('the next send appends a pending change entry first; an unshielded send prompts once', async () => {
  const f = funded({ crashAfterLanding: 1 });
  await assert.rejects((await f.payments()).pay(shielded(20n)), Crash);
  f.chain.dead = false;
  await (await f.payments()).pay({ kind: 'unshielded', color, amount: 10n, to: UNSHIELDED });
  assert.deepEqual(f.chain.log, ['withdraw_shielded', 'append_inbox', 'withdraw_unshielded']);
  assert.deepEqual([f.chain.prompts, f.chain.unshielded], [3, 90n]);
  await settled(f);
});

test('a second pay while one runs is refused, so a double tap pays once', async () => {
  const f = funded();
  const payments = await f.payments();
  const pay = { kind: 'unshielded', color, amount: 10n, to: UNSHIELDED } as const;
  const [first, second] = await Promise.allSettled([payments.pay(pay), payments.pay(pay)]);
  assert.equal(first.status, 'fulfilled');
  assert.ok(second.status === 'rejected' && second.reason instanceof PaymentPendingError);
  assert.deepEqual([f.chain.unshielded, f.chain.prompts], [90n, 1]);
});

test('two tabs on one store pay one at a time under the lock, and neither drops the other', async () => {
  const f = funded();
  let held: Promise<unknown> = Promise.resolve();
  const lock: PlatformLock = (_name, fn) => {
    const next = held.then(fn, fn);
    held = next.catch(() => undefined);
    return next;
  };
  const tab = async () =>
    createPayments({ ...f.input, store: await loadCoinStore(f.local, scope), lock });
  const [a, b] = [await tab(), await tab()];
  const pay = { kind: 'unshielded', color, amount: 10n, to: UNSHIELDED } as const;
  await Promise.all([a.pay(pay), b.pay(pay)]);
  assert.equal((await finishedPayments(f.local, scope)).length, 2);
  assert.equal(f.chain.unshielded, 80n);
});

test('an indexed send is sent, and an absent send expires only after the indexed deadline', async () => {
  const f = funded({ lostAt: 1 });
  const pay = { kind: 'unshielded', color, amount: 10n, to: UNSHIELDED } as const;
  await assert.rejects((await f.payments()).pay(pay), Crash);
  f.chain.dead = false;
  const [open] = await pendingPayments(f.local, scope);
  assert.ok(open);
  // The client clock is far past the ttl; the indexer's latest block is not.
  const late = { ...f.input, now: () => 10_000_000 };
  const restart = async () =>
    createPayments({ ...late, store: await loadCoinStore(f.local, scope) });
  assert.equal(await (await restart()).reconcile(), open.id);
  await assert.rejects((await restart()).pay(pay), {
    _tag: 'PaymentPendingError',
    payment: open.id,
    deadline: 601_000,
  });
  const tx = (1).toString(16).padStart(64, '0');
  f.chain.txs.set(tx, {
    id: tx,
    level: 'final',
    block: { height: 1, hash: tx },
    result: 'succeeded',
  });
  assert.equal(await (await restart()).reconcile(), undefined);
  assert.deepEqual(
    (await finishedPayments(f.local, scope)).map((p) => p.outcome),
    ['sent'],
  );

  const g = funded({ lostAt: 1 });
  await assert.rejects((await g.payments()).pay(pay), Crash);
  g.chain.dead = false;
  g.chain.time = 10_000_000;
  assert.equal(await (await g.payments()).reconcile(), undefined);
  assert.deepEqual(
    (await finishedPayments(g.local, scope)).map((p) => p.outcome),
    ['expired'],
  );
});

test('a send that lands between the row read and the block time read is not refused', async () => {
  const f = funded({ lostAt: 1 });
  const pay = { kind: 'unshielded', color, amount: 10n, to: UNSHIELDED } as const;
  await assert.rejects((await f.payments()).pay(pay), Crash);
  f.chain.dead = false;
  const tx = (1).toString(16).padStart(64, '0');
  const landed = {
    id: tx,
    level: 'final',
    block: { height: 1, hash: tx },
    result: 'succeeded',
  } as const;
  const indexer = {
    ...f.input.indexer,
    latestBlockTime: () => {
      f.chain.txs.set(tx, landed);
      return Promise.resolve(10_000_000);
    },
  };
  const payments = createPayments({
    ...f.input,
    indexer,
    store: await loadCoinStore(f.local, scope),
  });
  await payments.reconcile();
  await payments.reconcile();
  assert.deepEqual(
    (await finishedPayments(f.local, scope)).map((p) => p.outcome),
    ['sent'],
  );
});

test('createPayments refuses a ttlMs that is negative, NaN, or not a safe integer', () => {
  const f = funded();
  for (const ttlMs of [-1, Number.NaN, 1.5, 2 ** 53]) {
    assert.throws(
      () => createPayments({ ...f.input, store: createCoinStore(), ttlMs }),
      RangeError,
    );
  }
});
