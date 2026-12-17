import type { InboxKey } from '../inbox/entry.js';
import { readAccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import { walkInbox } from '../inbox/walk.js';
import type { BlockRef, CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import { contractCommitment, outputPositions } from './positions.js';
import type { CoinStore } from './store.js';

export interface ReceiveInput {
  readonly address: ContractAddress;
  /** The block of the state that `watchContract` emitted. It can be a best block of the node. */
  readonly seen: BlockRef;
  /** The `ledger` function of the account's ACC module. */
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs' | 'zswapEvents'>;
  readonly key: InboxKey;
  readonly store: CoinStore;
  /** The last bigint that a receive gave, or `0n`. */
  readonly from: bigint;
  readonly options?: CallOptions;
}

/**
 * Holds a new entry's coin only when the block where the indexer's state changed created it.
 * Resolves with the next `from`, which stays at the first entry that is still a candidate.
 * `undefined` while the indexer is behind `seen`: retry faster than one block, and stop when the
 * watch emits again. A throw can leave entries offered; a retry is safe.
 */
export async function receiveCoins(input: ReceiveInput): Promise<bigint | undefined> {
  const { address, store } = input;
  // Only the indexer's state has the block where it changed, and its blocks are final.
  const read = await input.indexer.callInputs(address, input.options);
  if (read === undefined || read.block.height < input.seen.height) return undefined;
  const { state } = read;
  const account = await readAccountLedger(state.bytes, input.ledger);
  const { candidates, next } = await walkInbox(account, input.key, input.from);
  if (candidates.length === 0) return next;
  const created = await outputPositions(input.indexer, state.block, input.options);
  if (created === undefined) return undefined;
  for (const candidate of candidates) {
    store.offer(candidate);
    const mtIndex = created.get(await contractCommitment(candidate, address));
    if (mtIndex !== undefined) store.hold(candidate, mtIndex);
  }
  let until = next;
  for (const { state, inboxIndex } of store.coins()) {
    const open = state === 'candidate' && inboxIndex !== undefined && inboxIndex >= input.from;
    if (open && inboxIndex < until) until = inboxIndex;
  }
  return until;
}
