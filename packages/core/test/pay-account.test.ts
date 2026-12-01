import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCoinStore,
  finishedPayments,
  loadCoinStore,
  pendingPayments,
} from '@midnight-ntwrk/mn-passport-core';
import {
  RelayKeyLostError,
  createPayments,
  type PaymentEvent,
} from '@midnight-ntwrk/mn-passport-core/chain';
import { ADDRESS, PAYEE, fakeChain, type FakeChainOptions } from './fake-chain.js';

const scope = { network: 'undeployed', address: ADDRESS };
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
  return { ...f, payments, keys };
}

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
  const cases: FakeChainOptions[] = [{ crashAfterLanding: 1 }, { crashAfterLanding: 2 }];
  for (let n = 1; n < 12; n++) cases.push({ crashAtWrite: n });
  let crashed = 0;
  for (const options of cases) {
    const f = funded(options);
    await (await f.payments()).pay(pay).catch(() => undefined);
    if (!f.chain.dead) continue;
    crashed++;
    f.chain.dead = false;
    const prompts = f.chain.prompts;
    assert.equal(await (await f.payments()).reconcile({ relay: true }), undefined);
    assert.equal(f.chain.prompts, prompts, 'the second leg never prompts');
    assert.deepEqual(await pendingPayments(f.local, scope), []);
    // The value is with the payer or with the payee, never in a wallet.
    assert.equal(f.chain.unshielded + f.chain.payee, 100n);
    assert.ok([...f.chain.wallets.values()].every((v) => v === 0n));
    const [done] = await finishedPayments(f.local, scope);
    // A stop before the journal entry leaves none.
    const ends = f.chain.payee === 10n ? ['sent'] : [undefined, 'refused'];
    assert.ok(ends.includes(done?.outcome), String(done?.outcome));
  }
  assert.ok(crashed >= 6, `only ${crashed} stops`);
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
  assert.equal(await (await f.payments()).reconcile({ relay: true }), undefined);
  assert.deepEqual([f.chain.unshielded, f.chain.payee, f.chain.txs.size], [100n, 0n, 3]);
  assert.equal((await finishedPayments(f.local, scope))[0]?.outcome, 'returned');
});

test('a lost wallet key stops the second leg with a typed error and keeps the entry', async () => {
  const f = funded({ crashAfterLanding: 1 });
  await (await f.payments()).pay(pay).catch(() => undefined);
  f.chain.dead = false;
  for (const key of f.keys()) f.local.entries.delete(key);
  await assert.rejects((await f.payments()).reconcile({ relay: true }), RelayKeyLostError);
  assert.equal((await pendingPayments(f.local, scope)).length, 1);
});

test('a send that the journal ends as refused keeps the wallet key, as leg one can still show', async () => {
  const f = funded({ lostAt: 1 });
  await assert.rejects((await f.payments()).pay(pay));
  f.chain.dead = false;
  // Past the payment's deadline and the indexer's lag, with no block that holds it.
  assert.equal(
    await (await f.payments(undefined, () => 1_000_000)).reconcile({ relay: true }),
    undefined,
  );
  assert.equal((await finishedPayments(f.local, scope))[0]?.outcome, 'refused');
  assert.equal(f.keys().length, 1);
});
