import { AccountNotFoundError } from '../activity.js';
import type { CoinDescription, InboxKey } from '../inbox/entry.js';
import { readAccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import { walkInbox } from '../inbox/walk.js';
import type { BlockRef, CallOptions, ContractAddress } from '../seams/common.js';
import { IndexerUnreachableError, MAX_CONTRACT_ACTIONS, type Indexer } from '../seams/indexer.js';
import { replayJournal, type PaymentJournal } from './journal.js';
import { blockEffects, contractCommitment, contractNullifier } from './positions.js';
import type { CoinStore } from './store.js';

/** Goes on at the block of the scan that gave it. */
export interface CoinScanCursor {
  readonly block: BlockRef;
  readonly inboxCount: bigint;
  readonly next: bigint;
}

export interface CoinScanInput {
  readonly address: ContractAddress;
  /** The `ledger` function of the account's ACC module. */
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs' | 'contractActions' | 'zswapEvents'>;
  readonly key: InboxKey;
  readonly cursor?: CoinScanCursor;
  /** The most inbox entries that this call opens, at least 1. Default: all. */
  readonly maxEntries?: bigint;
  readonly options?: CallOptions;
}

export type ScannedCoin =
  | (CoinDescription & {
      readonly status: 'live' | 'spent';
      readonly inboxIndex: bigint;
      readonly mtIndex: bigint;
    })
  | (CoinDescription & {
      readonly status: 'unknown';
      readonly inboxIndex: bigint;
      /** `history`: the deposit can be older than the action window. */
      readonly reason: 'not-found' | 'history';
    });

export interface CoinScan {
  /** Every status is as of this block. */
  readonly block: BlockRef;
  /** In inbox order. */
  readonly coins: readonly ScannedCoin[];
  readonly coverage: {
    /** The entries from `from` up to, not with, `to`. */
    readonly from: bigint;
    readonly to: bigint;
    readonly inboxCount: bigint;
    /** Entries that did not open with the key, or that repeat a coin. */
    readonly unopened: number;
    /** `partial` when the deploy is not in the newest `MAX_CONTRACT_ACTIONS` actions. */
    readonly history: 'complete' | 'partial';
  };
  /** `undefined` when the scan reached `inboxCount`. */
  readonly cursor: CoinScanCursor | undefined;
}

// Each read is one indexer request, so a long history goes a few blocks at a time.
const PARALLEL_READS = 8;

/**
 * Checks each inbox entry's coin against the chain at one block. Rejects with
 * `AccountNotFoundError` or `IndexerUnreachableError`, never with an empty scan. `undefined` while
 * the indexer is behind the cursor's block.
 */
export async function scanCoins(input: CoinScanInput): Promise<CoinScan | undefined> {
  const { address, indexer, cursor, options } = input;
  if (input.maxEntries !== undefined && input.maxEntries < 1n) {
    throw new RangeError('`maxEntries` must be at least 1.');
  }
  const read = await indexer.callInputs(address, options);
  if (read === undefined) throw new AccountNotFoundError();
  if (cursor !== undefined && read.block.height < cursor.block.height) return undefined;
  const block = cursor?.block ?? read.block;
  const account = await readAccountLedger(read.state.bytes, input.ledger);
  // The inbox only grows, so a later state holds the same entries below the pinned count.
  const inboxCount = cursor?.inboxCount ?? account.inbox_count;
  const from = cursor?.next ?? 0n;
  const end = input.maxEntries === undefined ? inboxCount : from + input.maxEntries;
  const to = end < inboxCount ? end : inboxCount;
  const walk = await walkInbox(account, input.key, from, to);

  const actions = await indexer.contractActions(address, MAX_CONTRACT_ACTIONS, options);
  if (actions === undefined) throw new AccountNotFoundError();
  const pinned = actions.filter((a) => a.block.height <= block.height);
  // Only the account's own calls move its coins, and a failed call applied nothing.
  const calls = new Map<string, BlockRef>();
  for (const a of pinned)
    if (a.kind === 'call' && a.result !== 'failed') calls.set(a.block.hash, a.block);
  const outputs = new Map<string, bigint>();
  const nullifiers = new Set<string>();
  const blocks = [...calls.values()];
  for (let i = 0; i < blocks.length; i += PARALLEL_READS) {
    const batch = blocks.slice(i, i + PARALLEL_READS);
    for (const effects of await Promise.all(batch.map((b) => blockEffects(indexer, b, options)))) {
      // The action list named the block, so a missing one is the indexer's fault.
      if (effects === undefined) throw new IndexerUnreachableError('response');
      for (const [commitment, mtIndex] of effects.outputs) outputs.set(commitment, mtIndex);
      for (const nullifier of effects.nullifiers) nullifiers.add(nullifier);
    }
  }
  const history = pinned.some((a) => a.kind === 'deploy') ? 'complete' : 'partial';

  const coins: ScannedCoin[] = [];
  for (const candidate of walk.candidates) {
    const mtIndex = outputs.get(await contractCommitment(candidate, address));
    if (mtIndex === undefined) {
      const reason = history === 'complete' ? 'not-found' : 'history';
      coins.push({ ...candidate, status: 'unknown', reason });
      continue;
    }
    const spent = nullifiers.has(await contractNullifier(candidate, address));
    coins.push({ ...candidate, status: spent ? 'spent' : 'live', mtIndex });
  }
  return {
    block,
    coins,
    coverage: { from, to, inboxCount, unopened: walk.unopened, history },
    cursor: to < inboxCount ? { block, inboxCount, next: to } : undefined,
  };
}

/**
 * Never removes a coin. Replays `journal` last, so a send that landed after the scan's block
 * still spends its input and holds its change.
 */
export function applyCoinScan(
  store: CoinStore,
  scan: CoinScan,
  journal?: Pick<PaymentJournal, 'entries'>,
): void {
  for (const coin of scan.coins) {
    if (coin.status === 'live') store.hold(coin, coin.mtIndex);
    else if (coin.status === 'spent') {
      // `markSpent` keeps only a tree position the store already has; activity reads it.
      store.hold(coin, coin.mtIndex);
      store.markSpent(coin);
    } else store.offer(coin);
  }
  if (journal !== undefined) replayJournal(journal, store);
}
