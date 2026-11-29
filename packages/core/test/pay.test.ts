import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCoinStore,
  deriveInboxKey,
  finishedPayments,
  loadCoinStore,
  openInboxEntry,
  pendingPayments,
} from '@midnight-ntwrk/mn-passport-core';
import {
  NoCoinLargeEnoughError,
  PaymentNotSpentError,
  createPayments,
  type PaymentEvent,
} from '@midnight-ntwrk/mn-passport-core/chain';
import { ADDRESS, CHANGE, Crash, fakeChain, type FakeChainOptions } from './fake-chain.js';

const SHIELDED =
  'mn_shield-addr_undeployed1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rus2pgdz5wj2tf484z5642av4kh2lv93k2emfddkk7utnw4mhj7ma0cc37htx';
const UNSHIELDED = 'mn_addr_undeployed1gpq5ys6yg4rywjzfff95cn2wfag9z5jn2324v46ct9d9khzate0s38c6m6';
const color = CHANGE.color;
// The change of a 20 send is the fixture's coin, so its tree position decodes from real events.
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
  const cases: FakeChainOptions[] = [{ crashAfterLanding: 1 }, { crashAfterLanding: 2 }];
  for (let n = 1; n < 20; n++) cases.push({ crashAtWrite: n });
  let crashed = 0;
  for (const options of cases) {
    const f = funded(options);
    const payments = await f.payments();
    await payments.pay(shielded(20n)).catch(() => undefined);
    if (!f.chain.dead) continue;
    crashed++;
    f.chain.dead = false;
    assert.equal(await (await f.payments()).reconcile({ append: true }), undefined);
    await settled(f);
  }
  assert.ok(crashed >= 8, `only ${crashed} stops`);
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
  const before = [f.chain.prompts, f.chain.txs.size];
  const bad = { kind: 'unshielded', color, amount: 10n, to: UNSHIELDED } as const;
  await assert.rejects((await f.payments()).pay({ ...bad, to: 'not-an-address' }), {
    _tag: 'AddressError',
  });
  await assert.rejects((await f.payments()).pay({ ...bad, amount: 1n << 128n }), RangeError);
  assert.deepEqual([f.chain.prompts, f.chain.txs.size], before);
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
