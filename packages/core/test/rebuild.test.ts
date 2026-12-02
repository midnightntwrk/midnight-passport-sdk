import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountNotFoundError,
  IndexerUnreachableError,
  createCoinStore,
  deriveInboxKey,
  loadCoinStore,
  loadPaymentJournal,
  saveCoinStore,
  type CoinDescription,
  type CoinStore,
} from '@midnight-ntwrk/mn-passport-core';
import {
  applyCoinScan,
  createPayments,
  scanCoins,
  type CoinScanCursor,
} from '@midnight-ntwrk/mn-passport-core/chain';
import { ADDRESS, CHANGE, Crash, fakeChain, type FakeChainOptions } from './fake-chain.js';

const SHIELDED =
  'mn_shield-addr_undeployed1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rus2pgdz5wj2tf484z5642av4kh2lv93k2emfddkk7utnw4mhj7ma0cc37htx';
const scope = { network: 'undeployed', address: ADDRESS };
const coin = (n: number, value = 100n): CoinDescription => ({
  nonce: new Uint8Array(32).fill(n),
  color: CHANGE.color,
  value,
});

/** One deposit of each value on chain, and the store that received them. */
async function funded(values: readonly bigint[], options: FakeChainOptions = {}) {
  const f = fakeChain(options);
  const store = createCoinStore();
  for (const [i, value] of values.entries()) {
    await f.deposit(coin(i + 1, value));
    store.hold(coin(i + 1, value), f.chain.live.get(f.id(coin(i + 1, value))) ?? assert.fail());
  }
  await saveCoinStore(f.local, scope, store);
  const scan = (cursor?: CoinScanCursor, maxEntries?: bigint) =>
    scanCoins({
      address: ADDRESS,
      ledger: f.ledger,
      indexer: f.indexer,
      key: (e) => deriveInboxKey(f.chain.encSecret.slice(), e),
      ...(cursor ? { cursor } : {}),
      ...(maxEntries === undefined ? {} : { maxEntries }),
    });
  // Each call stands for a restart: it loads the saved store.
  const payments = async () =>
    createPayments({ ...f.payments, store: await loadCoinStore(f.local, scope) });
  const send = async (amount: bigint) =>
    (await payments()).pay({ kind: 'shielded', color: CHANGE.color, amount, to: SHIELDED });
  return { ...f, scan, send, payments };
}

const hundreds = (n: number): bigint[] => Array<bigint>(n).fill(100n);

const held = (store: CoinStore, id: (c: CoinDescription) => string) =>
  new Map(store.coins().flatMap((c) => (c.state === 'held' ? [[id(c), c.mtIndex]] : [])));

test('a store rebuilt from nothing holds what the store that paid holds, and the spent coin stays spent', async () => {
  const f = await funded(hundreds(3));
  await f.send(30n);
  const original = await loadCoinStore(f.local, scope);
  const scan = (await f.scan()) ?? assert.fail();
  assert.deepEqual(
    scan.coins.map((c) => c.status),
    ['spent', 'live', 'live', 'live'],
  );
  const rebuilt = createCoinStore();
  applyCoinScan(rebuilt, scan);
  const byId = (store: CoinStore) => new Map(store.coins().map((c) => [f.id(c), c]));
  assert.deepEqual(byId(rebuilt), byId(original));
  assert.deepEqual(held(rebuilt, f.id), f.chain.live);
  assert.equal(rebuilt.coins().find((c) => f.id(c) === f.id(coin(1)))?.state, 'spent');
});

test('an entry for a coin that does not exist is unknown and not counted', async () => {
  const f = await funded(hundreds(1));
  await f.claim(coin(9, 5_000n));
  const scan = (await f.scan()) ?? assert.fail();
  const bogus = scan.coins.find((c) => c.value === 5_000n);
  assert.deepEqual(
    [bogus?.status, bogus?.status === 'unknown' && bogus.reason],
    ['unknown', 'not-found'],
  );
  const store = createCoinStore();
  applyCoinScan(store, scan);
  assert.equal(store.total(CHANGE.color), 100n);
});

test('a scan stopped and continued after new deposits and a send gives the same report', async () => {
  const f = await funded([300n, 200n, 100n]);
  const whole = (await f.scan()) ?? assert.fail();
  const first = (await f.scan(undefined, 1n)) ?? assert.fail();
  await f.deposit(coin(4));
  // The smallest coin that covers it is the last entry, so a later page would see the spend.
  await f.send(100n);
  assert.equal(f.chain.live.has(f.id(coin(3))), false);
  const pages = [first];
  for (let cursor = first.cursor; cursor; cursor = pages.at(-1)?.cursor) {
    pages.push((await f.scan(cursor, 1n)) ?? assert.fail('behind'));
  }
  assert.deepEqual(
    pages.flatMap((p) => p.coins),
    whole.coins,
  );
  assert.ok(pages.every((p) => p.block.hash === whole.block.hash));
  assert.equal(pages.at(-1)?.coverage.to, 3n);
});

test('a pin from before a landed send, with the journal, holds the change and not the spent coin', async () => {
  const f = await funded(hundreds(2), { crashAfterLanding: 1 });
  const before = f.chain.actions.length;
  await assert.rejects(f.send(30n), Crash);
  f.chain.dead = false;
  // The journal now has the landing, and the change entry is not appended.
  assert.notEqual(await (await f.payments()).reconcile(), undefined);
  f.chain.indexedHeight = before;
  const scan = (await f.scan()) ?? assert.fail();
  assert.equal(scan.coins.length, 2, 'the change entry never went out');
  const store = createCoinStore();
  applyCoinScan(store, scan, await loadPaymentJournal(f.local, scope));
  assert.deepEqual(held(store, f.id), f.chain.live);
});

test('past the action window an old deposit is unknown, and a newer one is still decided', async () => {
  const f = await funded(hundreds(3), { actionCap: 2 });
  const scan = (await f.scan()) ?? assert.fail();
  assert.deepEqual(
    scan.coins.map((c) => (c.status === 'unknown' ? c.reason : c.status)),
    ['history', 'live', 'live'],
  );
  assert.equal(scan.coverage.history, 'partial');
});

test('a read that fails, or a page of no entries, rejects with a typed error, never an empty report', async () => {
  const f = await funded(hundreds(1));
  const down = Promise.reject(new IndexerUnreachableError('network'));
  down.catch(() => undefined);
  f.indexer.contractActions = () => down;
  await assert.rejects(f.scan(), IndexerUnreachableError);

  const g = await funded(hundreds(1));
  g.chain.events.delete(g.chain.actions.at(-1)?.hash ?? assert.fail());
  await assert.rejects(
    g.scan(),
    (e: unknown) => e instanceof IndexerUnreachableError && e.reason === 'response',
  );

  // A page of no entries gives a cursor that never moves.
  await assert.rejects(g.scan(undefined, 0n), RangeError);

  const h = await funded([]);
  h.indexer.callInputs = () => Promise.resolve(undefined);
  await assert.rejects(h.scan(), AccountNotFoundError);
});

test('the scan of 10 and 100 entries reads the state, the history, and each call block once', async (t) => {
  for (const n of [10, 100]) {
    const f = await funded(hundreds(n));
    const started = performance.now();
    const scan = (await f.scan()) ?? assert.fail();
    const ms = performance.now() - started;
    assert.equal(scan.coins.filter((c) => c.status === 'live').length, n);
    assert.deepEqual(f.chain.reads, { callInputs: 1, contractActions: 1, zswapEvents: n });
    t.diagnostic(`${String(n)} entries: ${ms.toFixed(0)} ms, ${String(n + 2)} indexer requests`);
  }
});
