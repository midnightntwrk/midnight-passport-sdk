import { PassportError } from '../passport-error.js';
import type { StateSource } from '../state-source.js';
import type { BlockRef, CallOptions, ContractAddress, TransactionId } from './common.js';
import type { TransactionResult, TransactionStatus } from './transaction.js';

export interface ContractState {
  readonly address: ContractAddress;
  /** The serialized ledger contract state. */
  readonly bytes: Uint8Array;
  readonly block: BlockRef;
}

export interface LedgerParametersRead {
  /** The serialized ledger parameters: the cost model that the node checks a transaction with. */
  readonly bytes: Uint8Array;
  readonly block: BlockRef;
}

/** The inputs of a call builder, all as of `block`. */
export interface CallInputs {
  /** `state.block` is the block where the state last changed. */
  readonly state: ContractState;
  readonly ledgerParameters: Uint8Array;
  /** The serialized Zswap chain state, with only the contract's coins in it. */
  readonly zswapChainState: Uint8Array;
  readonly block: BlockRef;
}

/** One deploy, call, or maintenance update of a contract, from a final block. */
export interface ContractAction {
  readonly kind: 'deploy' | 'call' | 'update';
  /** The circuit of a call. `undefined` for a deploy or an update. */
  readonly entryPoint: string | undefined;
  /** The transaction hash, lowercase hex. */
  readonly hash: string;
  /** The ids that `transaction(id)` finds this transaction by. */
  readonly ids: readonly TransactionId[];
  readonly block: BlockRef;
  /** The block time, in epoch milliseconds. */
  readonly time: number;
  readonly result: TransactionResult;
  /** The tree positions of the transaction's shielded outputs: `start` up to, not with, `end`. */
  readonly zswap: { readonly start: bigint; readonly end: bigint };
  /** The contract's unshielded balances after the action, keyed by lowercase hex color. */
  readonly unshieldedBalances: ReadonlyMap<string, bigint>;
}

/** An unshielded coin that a transaction gave to a wallet address. */
export interface UnshieldedOutput {
  /** The owner's address in the wallet's spelling. */
  readonly owner: string;
  /** Lowercase hex. */
  readonly color: string;
  readonly value: bigint;
  /** Lowercase hex. A spend names the coin by this hash and `outputNo`. */
  readonly intentHash: string;
  readonly outputNo: number;
}

/** The most that one `contractActions` read gives. */
export const MAX_CONTRACT_ACTIONS = 500;

// `current()` returns `undefined` before the first value, so a watch cannot use `undefined` for "not found".
export type Lookup<A> = { readonly found: true; readonly value: A } | { readonly found: false };

/** An abort gives `CancelledError`, never this error. */
export class IndexerUnreachableError extends PassportError {
  readonly _tag = 'IndexerUnreachableError';
  readonly code = 'INDEXER_UNREACHABLE';
  readonly reason: 'network' | 'status' | 'response' | 'timeout';

  constructor(reason: 'network' | 'status' | 'response' | 'timeout') {
    super(`The indexer could not be reached (${reason}).`);
    this.name = 'IndexerUnreachableError';
    this.reason = reason;
  }
}

/** A source that cannot be reached gives `IndexerUnreachableError`; it never reads as "not found". */
export interface Indexer {
  /** `undefined` when no contract is at `address`. */
  contractState(
    address: ContractAddress,
    options?: CallOptions,
  ): Promise<ContractState | undefined>;
  /** At the latest block that the source holds. */
  ledgerParameters(options?: CallOptions): Promise<LedgerParametersRead>;
  /** `undefined` when no contract is at `address` at the latest block that the source holds. */
  callInputs(address: ContractAddress, options?: CallOptions): Promise<CallInputs | undefined>;
  /**
   * The serialized Zswap ledger events of every transaction in `block`. A `zswapOutput` event
   * names its contract and its position in the commitment tree. `undefined` when the source has
   * no block with that hash yet. For the block where a contract changed, use
   * `callInputs(address).state.block`: a state from the node has the node's best block instead.
   */
  zswapEvents(block: BlockRef, options?: CallOptions): Promise<readonly Uint8Array[] | undefined>;
  /**
   * The newest `limit` actions, newest first. Pass an integer from 1 to `MAX_CONTRACT_ACTIONS`.
   * `undefined` when no contract is at `address`.
   */
  contractActions(
    address: ContractAddress,
    limit: number,
    options?: CallOptions,
  ): Promise<readonly ContractAction[] | undefined>;
  /** `undefined` when no block holds the transaction yet. */
  transaction(id: TransactionId, options?: CallOptions): Promise<TransactionStatus | undefined>;
  /** Milliseconds since the epoch. `undefined` before the indexer's first block. */
  latestBlockTime(options?: CallOptions): Promise<number | undefined>;
  /** The unshielded coins that the transaction made. `undefined` when no block holds it yet. */
  unshieldedOutputs(
    id: TransactionId,
    options?: CallOptions,
  ): Promise<readonly UnshieldedOutput[] | undefined>;
  watchContract(address: ContractAddress): StateSource<Lookup<ContractState>>;
  /** Starts at not found and ends at `final`. The level never goes back; `in-block` may not appear. */
  watchTransaction(id: TransactionId): StateSource<Lookup<TransactionStatus>>;
}
