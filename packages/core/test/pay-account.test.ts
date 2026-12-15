import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCoinStore,
  finishedPayments,
  loadCoinStore,
  PaymentPendingError,
  pendingPayments,
} from '@midnight-ntwrk/mn-passport-core';
import {
  DeviceKeysMissingError,
  RelayKeyLostError,
  createPayments,
  type PaymentEvent,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  ADDRESS,
  Crash,
  PAYEE,
  crashCases,
  expectedCrash,
  fakeChain,
  type FakeChainOptions,
} from './fake-chain.js';

const scope = { network: 'undeployed', address: ADDRESS };
const WALLET = 'mn_addr_undeployed1gpq5ys6yg4rywjzfff95cn2wfag9z5jn2324v46ct9d9khzate0s38c6m6';
const NIGHT = new Uint8Array(32);
const pay = {
  kind: 'account',
  color: NIGHT,
  amount: 10n,
  to: PAYEE,
  name: 'bob.passport.night',
} as const;

function funded(options: FakeChainOptions = {}) {
  const f = fakeChain(options);
  f.chain.unshielded = 100n;
  f.local.entries.set(`coins:${scope.network}:${scope.address}`, createCoinStore().serialize());
  // Each call stands for a restart: it loads the saved store.
  const payments = async (onEvent?: (e: PaymentEvent) => void, now?: () => number) =>
    createPayments({
      ...f.payments,
      ...(now ? { now } : {}),
      store: await loadCoinStore(f.local, scope),
      ...(onEvent ? { onEvent } : {}),
    });
  const keys = () => [...f.local.entries.keys()].filter((k) => k.startsWith('relay-key:'));
  return { ...f, input: f.payments, payments, keys };
}

test('an overdraw never prompts or opens a payment to a wallet or account', async () => {
  const f = funded();
  const events: PaymentEvent[] = [];
  const payments = await f.payments((e) => events.push(e));
  for (const target of [pay, { ...pay, kind: 'unshielded' as const, to: WALLET }]) {
    await assert.rejects(payments.pay({ ...target, amount: 101n }), {
      _tag: 'NotEnoughFundsError',
    });
  }
  assert.deepEqual([f.chain.prompts, events, await finishedPayments(f.local, scope)], [0, [], []]);
});

test('a payee that is not an account is refused before the prompt, the journal, and the wallet key', async () => {
  const f = funded({ payeeMissing: true });
  await assert.rejects((await f.payments()).pay(pay), { _tag: 'DepositTargetError' });
  assert.deepEqual([f.chain.prompts, f.chain.txs.size, f.keys()], [0, 0, []]);
  assert.deepEqual(await pendingPayments(f.local, scope), []);
});

test('an account payment takes one prompt, two transactions, and drops the wallet key', async () => {
  const f = funded();
  const steps: string[] = [];
  const result = await (await f.payments((e) => e.kind === 'step' && steps.push(e.step))).pay(pay);
  assert.equal(result.outcome, 'sent');
  assert.deepEqual(
    [f.chain.prompts, f.chain.txs.size, f.chain.payee, f.chain.unshielded],
    [1, 2, 10n, 90n],
  );
  assert.deepEqual(steps, ['intent', 'sent', 'deposit-sent', 'finished']);
  assert.deepEqual(f.keys(), []);
  const [done] = await finishedPayments(f.local, scope);
  assert.equal(done?.recipient, 'bob.passport.night');
  assert.equal(done?.transactionIds.length, 2);
});

test('a stop at any write or after a landing ends paid or refused after a restart, with no prompt', async () => {
  const control = funded();
  await (await control.payments()).pay(pay);
  for (const options of crashCases(control.chain)) {
    const f = funded(options);
    await (await f.payments()).pay(pay).catch(expectedCrash);
    assert.ok(f.chain.dead, JSON.stringify(options));
    f.chain.dead = false;
    const prompts = f.chain.prompts;
    assert.equal(await (await f.payments()).reconcile(), undefined);
    assert.equal(f.chain.prompts, prompts, 'the second leg never prompts');
    assert.deepEqual(await pendingPayments(f.local, scope), []);
    // The value is with the payer or with the payee, never in a wallet.
    assert.equal(f.chain.unshielded + f.chain.payee, 100n);
    assert.ok([...f.chain.wallets.values()].every((v) => v === 0n));
    assert.deepEqual(f.keys(), []);
    const [done] = await finishedPayments(f.local, scope);
    // A stop before the journal entry leaves none.
    const ends = f.chain.payee === 10n ? ['sent'] : [undefined, 'refused'];
    assert.ok(ends.includes(done?.outcome), String(done?.outcome));
  }
});

test('a deposit that fails on chain goes back to the payer, and the entry ends as returned', async () => {
  const f = funded({ failDepositTo: 'payee' });
  const result = await (await f.payments()).pay(pay);
  assert.equal(result.outcome, 'returned');
  assert.deepEqual([f.chain.unshielded, f.chain.payee, f.chain.prompts], [100n, 0n, 1]);
  assert.deepEqual(f.chain.log, ['withdraw_unshielded', 'return']);
  const [done] = await finishedPayments(f.local, scope);
  assert.equal(done?.outcome, 'returned');
});

test('a stop after the return lands shows the return as pending, and the resume ends it as returned', async () => {
  const f = funded({ failDepositTo: 'payee', crashAfterLanding: 3 });
  await assert.rejects((await f.payments()).pay(pay));
  f.chain.dead = false;
  const [open] = await pendingPayments(f.local, scope);
  assert.equal(open?.step, 'return-sent');
  assert.equal(await (await f.payments()).reconcile(), undefined);
  assert.deepEqual([f.chain.unshielded, f.chain.payee, f.chain.txs.size], [100n, 0n, 3]);
  assert.equal((await finishedPayments(f.local, scope))[0]?.outcome, 'returned');
});

test('a lost wallet key stops the second leg with a typed error and keeps the entry', async () => {
  const f = funded({ crashAfterLanding: 1 });
  await (await f.payments()).pay(pay).catch(() => undefined);
  f.chain.dead = false;
  for (const key of f.keys()) f.local.entries.delete(key);
  await assert.rejects((await f.payments()).reconcile(), RelayKeyLostError);
  assert.equal((await pendingPayments(f.local, scope)).length, 1);
});

test('a send that no block holds past its ttl ends expired and drops the wallet key', async () => {
  const f = funded({ lostAt: 1 });
  await assert.rejects((await f.payments()).pay(pay));
  f.chain.dead = false;
  // The indexer's latest block is past the payment's ttl, and no block holds it.
  f.chain.time = 1_000_000;
  assert.equal(await (await f.payments()).reconcile(), undefined);
  assert.equal((await finishedPayments(f.local, scope))[0]?.outcome, 'expired');
  assert.deepEqual(f.keys(), []);
});

test('a send that the indexer shows only after its deadline still runs leg two', async () => {
  const f = funded({ crashAfterLanding: 1 });
  await (await f.payments()).pay(pay).catch(() => undefined);
  f.chain.dead = false;
  const [id, status] = [...f.chain.txs].at(0) ?? assert.fail();
  f.chain.txs.delete(id);
  // The device clock is past the deadline, but the indexer's latest block is not.
  const late = await f.payments(undefined, () => 10_000_000);
  assert.notEqual(await late.reconcile(), undefined);
  f.chain.txs.set(id, status);
  assert.equal(await late.reconcile(), undefined);
  assert.deepEqual([f.chain.payee, f.chain.unshielded, f.keys()], [10n, 90n, []]);
});

test('the store alone cannot give the wallet key back', async () => {
  const f = funded({ crashAfterLanding: 1 });
  await (await f.payments()).pay(pay).catch(() => undefined);
  f.chain.dead = false;
  f.deviceKeys.keys.clear();
  await assert.rejects((await f.payments()).reconcile(), RelayKeyLostError);
});

test('an account payment on a platform with no device keys is refused before the prompt', async () => {
  const f = funded();
  const payments = createPayments({
    ...f.input,
    store: createCoinStore(),
    relay: {
      ...f.input.relay,
      platform: { randomBytes: f.input.relay.platform.randomBytes },
    },
  });
  await assert.rejects(payments.pay(pay), DeviceKeysMissingError);
  assert.deepEqual([f.chain.prompts, f.keys()], [0, []]);
  assert.deepEqual(await pendingPayments(f.local, scope), []);
});

test('a lost deposit reports the deadline saved before submission', async () => {
  const f = funded({ lostAt: 2 });
  const error: unknown = await (await f.payments()).pay(pay).catch((cause: unknown) => cause);
  assert.ok(error instanceof PaymentPendingError && error.cause instanceof Crash);
  const [open] = await pendingPayments(f.local, scope);
  assert.equal(open?.deadline, 601_000);
  assert.equal(error.deadline, open.deadline);
  assert.equal(error.payment, open.id);
});

test('a node refusal of the deposit keeps the entry open, and a stuck relay does not block the next payment', async () => {
  const f = funded({ refusedAt: 2 });
  const payments = await f.payments();
  const error: unknown = await payments.pay(pay).catch((cause: unknown) => cause);
  assert.ok(error instanceof PaymentPendingError);
  assert.equal(Reflect.get(error.cause ?? {}, '_tag'), 'NodeRefusedError');
  const [open] = await pendingPayments(f.local, scope);
  assert.ok(open && open.deadline === undefined);
  assert.equal(error.deadline, open.deadline);
  assert.equal(f.chain.payee, 0n);
  // The second leg cannot run while the device key is away.
  const keys = new Map(f.deviceKeys.keys);
  f.deviceKeys.keys.clear();
  await payments.pay({ kind: 'unshielded', color: NIGHT, amount: 5n, to: WALLET });
  for (const [name, key] of keys) f.deviceKeys.keys.set(name, key);
  assert.equal(await payments.reconcile(), undefined);
  assert.deepEqual([f.chain.payee, f.chain.unshielded, f.keys()], [10n, 85n, []]);
  const outcomes = (await finishedPayments(f.local, scope)).map((p) => p.outcome);
  assert.deepEqual(outcomes.sort(), ['sent', 'sent']);
});
