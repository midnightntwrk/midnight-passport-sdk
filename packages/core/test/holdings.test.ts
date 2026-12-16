import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { x25519 } from '@noble/curves/ed25519.js';
import { ContractState as RuntimeState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  IndexerUnreachableError,
  NIGHT_COLOR,
  createCoinStore,
  createStateSource,
  deriveInboxKey,
  sealInboxEntry,
  type BlockRef,
  type ContractState,
  type Lookup,
  type PassportError,
} from '@midnight-ntwrk/mn-passport-core';
import {
  readUnshielded,
  watchHoldings,
  type Holdings,
  type HoldingsInput,
} from '@midnight-ntwrk/mn-passport-core/chain';
import { ADDRESS, CHANGE, fakeChain } from './fake-chain.js';

const fixture: unknown = JSON.parse(
  readFileSync(new URL('../test/fixtures/deposit-events.json', import.meta.url), 'utf8'),
);
const field = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
const text = (value: unknown): string => {
  assert.equal(typeof value, 'string', 'the deposit events file has the wrong shape');
  return String(value);
};
const bytes = (hex: unknown) => new Uint8Array(Buffer.from(text(hex), 'hex'));
const coinField = (name: string) => field(field(fixture, 'coin'), name);
const address = text(field(fixture, 'address'));
const eventList = field(fixture, 'events');
assert.ok(Array.isArray(eventList));
const events = eventList.map(bytes);
// A shielded deposit of 1000 to `address` on a local node, of color zero.
const deposited = {
  nonce: bytes(coinField('nonce')),
  color: bytes(coinField('color')),
  value: BigInt(text(coinField('value'))),
};

const ZERO = '00'.repeat(32);
const NINE = '09'.repeat(32);
const blockAt = (height: number): BlockRef => ({
  height,
  hash: height.toString(16).padStart(64, '0'),
});
const emptyState = new RuntimeState().serialize();

/** The account and indexer as one fake. A test changes `account`, then emits a state. */
function setup(options: Partial<HoldingsInput> = {}) {
  const secret = x25519.utils.randomSecretKey();
  const account = {
    unshielded: new Map<Uint8Array, bigint>(),
    entries: [] as Uint8Array[],
  };
  let emit: ((value: Lookup<ContractState>) => void) | undefined;
  let fail: ((error: PassportError) => void) | undefined;
  const watch = createStateSource<Lookup<ContractState>>((e, f) => {
    emit = e;
    fail = f;
    return () => (emit = undefined);
  });
  // The block where the indexer's state last changed. Below `seen`, the indexer is behind.
  let indexed = blockAt(0);
  const depositBlock = blockAt(4);
  const saves: number[] = [];
  let downReads = 0;
  const store = createCoinStore();
  const input: HoldingsInput = {
    address,
    ledger: () => ({
      enc_key: x25519.getPublicKey(secret),
      auth_nonce: 0n,
      inbox_count: BigInt(account.entries.length),
      inbox: {
        member: (i: bigint) => i < BigInt(account.entries.length),
        lookup: (i: bigint) => account.entries[Number(i)],
      },
      unshielded_balances: account.unshielded,
    }),
    indexer: {
      watchContract: () => watch,
      callInputs: (at) =>
        downReads-- > 0
          ? Promise.reject(new IndexerUnreachableError('network'))
          : Promise.resolve({
              state: { address: at, bytes: emptyState, block: indexed },
              ledgerParameters: new Uint8Array(),
              zswapChainState: new Uint8Array(),
              block: indexed,
            }),
      zswapEvents: (block) => Promise.resolve(block.hash === depositBlock.hash ? events : []),
      contractActions: () => Promise.resolve([]),
    },
    key: (ephemeral) => deriveInboxKey(secret, ephemeral),
    store,
    save: () => Promise.resolve(void saves.push(store.coins().length)),
    retryMs: 1,
    ...options,
  };
  const seen: Holdings[] = [];
  const errors: PassportError[] = [];
  const holdings = watchHoldings(input);
  const stop = holdings.subscribe(
    (value) => seen.push(value),
    (error) => errors.push(error),
  );
  const at = (height: number, indexerHeight = height) => {
    indexed = blockAt(indexerHeight);
    assert.ok(emit, 'the holdings watch follows the account');
    emit({ found: true, value: { address, bytes: emptyState, block: blockAt(height) } });
  };
  const deposit = async () => {
    account.entries.push(await sealInboxEntry(x25519.getPublicKey(secret), deposited));
  };
  return {
    account,
    store,
    saves,
    seen,
    errors,
    holdings,
    stop,
    at,
    deposit,
    missing: () => emit?.({ found: false }),
    // The indexer reaches a block with no new watch value: the state bytes did not change.
    catchUp: (height: number) => (indexed = blockAt(height)),
    fail: (e: PassportError) => fail?.(e),
    failReads: (count: number) => (downReads = count),
    /** Waits until `ready` holds, for at most 5 s. */
    until: async (ready: () => boolean) => {
      for (const end = Date.now() + 5_000; !ready();) {
        assert.ok(Date.now() < end, 'the wanted value never came');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
  };
}

const rows = (value: Holdings | undefined) =>
  value?.colors.map((c) => [c.color, c.unshielded, c.shielded, c.unchecked]);

test('holdings add the public balance and the coin store per color, and follow a deposit', async () => {
  const t = setup();
  t.account.unshielded.set(new Uint8Array(32), 700n);
  t.store.offer({
    ...deposited,
    nonce: new Uint8Array(32).fill(1),
    color: bytes(NINE),
    inboxIndex: 9n,
  });
  t.store.hold({ nonce: new Uint8Array(32).fill(2), color: bytes(NINE), value: 50n }, 3n);
  t.at(3);
  await t.until(() => t.seen.length > 0);
  assert.deepEqual(rows(t.seen.at(-1)), [
    [ZERO, 700n, 0n, 0n],
    [NINE, 0n, 50n, 1000n],
  ]);
  assert.equal(t.seen.at(-1)?.stale, false);
  assert.deepEqual(t.saves, [], 'a receive that found nothing does not save');

  // A shielded and an unshielded deposit from another wallet land in block 4.
  t.account.unshielded.set(new Uint8Array(32), 1200n);
  await t.deposit();
  t.at(4);
  await t.until(() => t.saves.length > 0 && rows(t.seen.at(-1))?.[0]?.[2] === 1000n);
  assert.deepEqual(rows(t.seen.at(-1)), [
    [ZERO, 1200n, 1000n, 0n],
    [NINE, 0n, 50n, 1000n],
  ]);
  assert.deepEqual(t.seen.at(-1)?.block, blockAt(4));
  assert.deepEqual(t.saves, [3]);
  t.stop();
});

test('the public balance shows at once, and the coin when the indexer catches up', async () => {
  const t = setup();
  await t.deposit();
  t.account.unshielded.set(new Uint8Array(32), 5n);
  // The node gave block 4, and the indexer still holds block 3.
  t.at(4, 3);
  await t.until(() => t.seen.length > 0);
  assert.deepEqual(rows(t.seen[0]), [[ZERO, 5n, 0n, 0n]]);
  t.catchUp(4);
  await t.until(() => t.seen.length > 1);
  assert.deepEqual(rows(t.seen.at(-1)), [[ZERO, 5n, 1000n, 0n]]);
  t.stop();
});

test('an unreachable indexer marks the last value stale, and never reports empty', async () => {
  const t = setup();
  const down = new IndexerUnreachableError('network');
  t.fail(down);
  assert.deepEqual([t.seen, t.errors], [[], [down]], 'no value yet gives the error only');

  t.account.unshielded.set(new Uint8Array(32), 8n);
  t.at(3);
  await t.until(() => t.seen.length > 0);
  t.fail(down);
  assert.deepEqual(rows(t.seen.at(-1)), [[ZERO, 8n, 0n, 0n]]);
  assert.equal(t.seen.at(-1)?.stale, true);
  assert.equal(t.holdings.current()?.stale, true);
  assert.deepEqual(t.errors, [down, down]);

  t.at(5);
  await t.until(() => t.seen.at(-1)?.stale === false);
  t.stop();
});

test('a receive that cannot reach the indexer marks the value stale, and a retry clears it', async () => {
  const t = setup();
  await t.deposit();
  t.failReads(1);
  t.at(4);
  await t.until(() => rows(t.seen.at(-1))?.[0]?.[2] === 1000n);
  assert.deepEqual(
    t.seen.map((h) => h.stale),
    [false, true, false],
  );
  assert.deepEqual(
    t.errors.map((e) => e._tag),
    ['IndexerUnreachableError'],
  );
  t.stop();
});

test('an account that is not indexed yet gives no value, not zero holdings', async () => {
  const t = setup();
  t.missing();
  // Nothing must come, so this waits a fixed time.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([t.seen, t.errors], [[], []]);
  t.stop();
});

test('the unshielded read needs no inbox key, and keys each balance by the hex color', async () => {
  const state = { address, bytes: emptyState, block: blockAt(1) };
  const balances = await readUnshielded(state, () => ({
    enc_key: new Uint8Array(32),
    auth_nonce: 0n,
    inbox_count: 0n,
    inbox: { member: () => false, lookup: () => undefined },
    unshielded_balances: new Map([[new Uint8Array(32), 100_000_000n]]),
  }));
  assert.equal(balances.get(NIGHT_COLOR), 100_000_000n);
});

test('a deposit that a later account action followed is held and spendable', async () => {
  const f = fakeChain();
  const first = { nonce: new Uint8Array(32).fill(1), color: CHANGE.color, value: 100n };
  await f.deposit(first);
  await f.deposit({ ...first, nonce: new Uint8Array(32).fill(2), value: 200n });
  const block = f.chain.actions.at(-1)?.block ?? assert.fail();
  const store = createCoinStore();
  const holdings = watchHoldings({
    address: ADDRESS,
    ledger: () => ({ ...f.ledger(), unshielded_balances: new Map() }),
    indexer: {
      ...f.indexer,
      watchContract: () =>
        createStateSource((emit) => {
          emit({ found: true, value: { address: ADDRESS, bytes: emptyState, block } });
          return () => undefined;
        }),
    },
    key: (e) => deriveInboxKey(f.chain.encSecret.slice(), e),
    store,
    retryMs: 1,
  });
  const seen: Holdings[] = [];
  const stop = holdings.subscribe((value) => seen.push(value));
  for (const end = Date.now() + 5_000; rows(seen.at(-1))?.[0]?.[2] !== 300n;) {
    assert.ok(Date.now() < end, 'the first deposit is never held');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.deepEqual(store.select(first.color, first.value)?.nonce, first.nonce);
  stop();
});
