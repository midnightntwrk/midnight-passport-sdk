import { AccountStateError } from '../acc-call.js';
import { sameBytes } from '../bytes.js';
import { toHex } from '../hex.js';
import type { InboxKey } from '../inbox/entry.js';
import { readAccountLedger, type AccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import type { PassportError } from '../passport-error.js';
import type { BlockRef, ContractAddress } from '../seams/common.js';
import type { ContractState, Indexer } from '../seams/indexer.js';
import { createStateSource, type StateSource } from '../state-source.js';
import { sleep } from '../timer.js';
import { UpstreamError } from '../upstream-error.js';
import { receiveCoins } from './receive.js';
import { applyCoinScan, scanCoins } from './rebuild.js';
import type { CoinStore } from './store.js';

export interface HoldingsInput {
  readonly address: ContractAddress;
  readonly indexer: Pick<
    Indexer,
    'watchContract' | 'callInputs' | 'contractActions' | 'zswapEvents'
  >;
  /** The `ledger` function of the account's ACC module. */
  readonly ledger: AccountLedgerOf;
  readonly key: InboxKey;
  /** The store that `createPayments` also takes. The watch is its only receiver, one per account. */
  readonly store: CoinStore;
  /** The inbox index of the first receive. Default: `0n`. */
  readonly from?: bigint;
  /** Runs only after a receive that changed the store. */
  readonly save?: (store: CoinStore) => Promise<void>;
  /** The wait before a receive tries again while the indexer is behind. Default: 2,000. */
  readonly retryMs?: number;
  /** Receive attempts after the first, while the indexer is behind or cannot be reached. Default: 10. */
  readonly retries?: number;
}

export interface ColorHolding {
  /** Lowercase hex. */
  readonly color: string;
  readonly unshielded: bigint;
  /** Held coins only. */
  readonly shielded: bigint;
  /** Coins that a depositor claims and the chain check has not held yet. */
  readonly unchecked: bigint;
}

export interface Holdings {
  /** The block of the account state. */
  readonly block: BlockRef;
  /** Sorted by color. A color with nothing is left out. */
  readonly colors: readonly ColorHolding[];
  /** `true` after a failed read: this is the last good value, not the chain now. */
  readonly stale: boolean;
}

const isBalance = (entry: unknown): entry is readonly [Uint8Array, bigint] =>
  Array.isArray(entry) && entry[0] instanceof Uint8Array && typeof entry[1] === 'bigint';

/** Keyed by lowercase hex color. Needs no inbox key, so it reads no shielded coin. */
export async function readUnshielded(
  state: ContractState,
  ledger: AccountLedgerOf,
): Promise<ReadonlyMap<string, bigint>> {
  return unshieldedBalances(await readAccountLedger(state.bytes, ledger));
}

export function unshieldedBalances(account: AccountLedger): ReadonlyMap<string, bigint> {
  const balances: unknown = Reflect.get(account, 'unshielded_balances');
  if (typeof balances !== 'object' || balances === null || !(Symbol.iterator in balances)) {
    throw new AccountStateError();
  }
  const out = new Map<string, bigint>();
  for (const entry of balances as Iterable<unknown>) {
    if (!isBalance(entry)) throw new AccountStateError();
    out.set(toHex(entry[0]), entry[1]);
  }
  return out;
}

function holdingsOf(
  block: BlockRef,
  unshielded: ReadonlyMap<string, bigint>,
  store: CoinStore,
): Holdings {
  const colors = new Map<string, { unshielded: bigint; shielded: bigint; unchecked: bigint }>();
  const row = (color: string) => {
    let found = colors.get(color);
    if (found === undefined)
      colors.set(color, (found = { unshielded: 0n, shielded: 0n, unchecked: 0n }));
    return found;
  };
  for (const [color, amount] of unshielded) row(color).unshielded += amount;
  for (const coin of store.coins()) {
    if (coin.state === 'held') row(toHex(coin.color)).shielded += coin.value;
    if (coin.state === 'candidate') row(toHex(coin.color)).unchecked += coin.value;
  }
  const list = [...colors]
    .filter(([, c]) => c.unshielded + c.shielded + c.unchecked > 0n)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([color, c]) => ({ color, ...c }));
  return { block, colors: list, stale: false };
}

const keyOf = (h: Holdings): string =>
  [h.stale, h.block.hash, ...h.colors.map((c) => Object.values(c).join(':'))].join('|');

const isPassportError = (error: unknown): error is PassportError =>
  typeof error === 'object' &&
  error !== null &&
  typeof Reflect.get(error, '_tag') === 'string' &&
  typeof Reflect.get(error, 'code') === 'string';

/**
 * Follows the account. The public balance shows at once; a new coin shows after its receive.
 * A failed read emits the last value with `stale: true`, then gives the error. An account that
 * is not indexed yet gives no value.
 */
export function watchHoldings(input: HoldingsInput): StateSource<Holdings> {
  const { store } = input;
  const retryMs = input.retryMs ?? 2_000;
  const retries = input.retries ?? 10;
  return createStateSource<Holdings>((emit, fail) => {
    let last: Holdings | undefined;
    let from = input.from ?? 0n;
    // Each state starts a new run, so an older run's late result is dropped.
    let run = 0;
    const show = (next: Holdings): void => {
      if (last !== undefined && keyOf(last) === keyOf(next)) return;
      emit((last = next));
    };
    const failed = (error: PassportError): void => {
      if (last !== undefined) show({ ...last, stale: true });
      fail(error);
    };
    const follow = async (state: ContractState, mine: number): Promise<void> => {
      const unshielded = await readUnshielded(state, input.ledger);
      if (mine !== run) return;
      show(holdingsOf(state.block, unshielded, store));
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt > 0) await sleep(retryMs, undefined);
        if (mine !== run) return;
        const before = store.serialize();
        let next: bigint | undefined;
        try {
          next = await receiveCoins({
            address: input.address,
            seen: state.block,
            ledger: input.ledger,
            indexer: input.indexer,
            key: input.key,
            store,
            from,
          });
          if (next !== undefined && store.coins().some((c) => c.state === 'candidate')) {
            const scan = await scanCoins(input);
            if (scan !== undefined) applyCoinScan(store, scan);
          }
        } catch (error) {
          // An outage marks the value stale; the next receive that works clears it.
          if (!isPassportError(error) || error._tag !== 'IndexerUnreachableError') throw error;
          if (mine === run) failed(error);
          continue;
        }
        if (next === undefined) continue;
        if (mine === run) from = next;
        if (input.save !== undefined && !sameBytes(before, store.serialize())) {
          await input.save(store);
        }
        if (mine === run) show(holdingsOf(state.block, unshielded, store));
        return;
      }
    };
    const unsubscribe = input.indexer.watchContract(input.address).subscribe((lookup) => {
      if (!lookup.found) return;
      const mine = ++run;
      // Errors go to `onError`; nothing awaits a watch listener.
      void follow(lookup.value, mine).catch((error: unknown) => {
        if (mine !== run) return;
        failed(
          isPassportError(error)
            ? error
            : new UpstreamError({ sourceTag: error instanceof Error ? error.name : undefined }),
        );
      });
    }, failed);
    return () => {
      run++;
      unsubscribe();
    };
  });
}
