import {
  IndexerUnreachableError,
  type BlockRef,
  type CallInputs,
  type CallOptions,
  type ContractAction,
  type ContractAddress,
  type ContractState,
  type HttpRequest,
  type HttpResponse,
  type Indexer,
  type LedgerParametersRead,
  type TransactionId,
  type TransactionResult,
  type TransactionStatus,
  type UnshieldedOutput,
} from '@midnight-ntwrk/mn-passport-core';
import { query } from './graphql.js';
import { decodeHex } from './hex.js';
import { mergeState } from './merge.js';
import { readNodeState } from './node.js';
import { ownSignal, type Data, type Endpoint } from './transport.js';

// Keep these in step with the indexer API of the pinned midnight-js version.
// Each query with a `$offset` is pinned to one hash. Unpinned, `block` and `contract` each follow
// the tip and can name two blocks.
const CONTRACT_STATE_QUERY = `query CONTRACT_STATE_QUERY($address: HexEncoded!, $offset: BlockOffset!) {
  block(offset: $offset) { height hash }
  contract(address: $address, offset: $offset) { state stateAt { height hash } }
}`;

const TX_ID_QUERY = `query TX_ID_QUERY($offset: TransactionOffset!) {
  transactions(offset: $offset) {
    __typename
    block { height hash }
    ... on RegularTransaction { transactionResult { status } }
  }
}`;

const UNSHIELDED_OUTPUTS_QUERY = `query UNSHIELDED_OUTPUTS_QUERY($offset: TransactionOffset!) {
  transactions(offset: $offset) {
    __typename
    ... on RegularTransaction {
      unshieldedCreatedOutputs { owner tokenType value intentHash outputIndex }
    }
  }
}`;

const HEAD_QUERY = `query HEAD_QUERY { block { height hash } }`;
const HEAD_TIME_QUERY = `query HEAD_TIME_QUERY { block { timestamp } }`;

const LEDGER_PARAMETERS_QUERY = `query LEDGER_PARAMETERS_QUERY { block { height hash ledgerParameters } }`;

const CALL_INPUTS_QUERY = `query CALL_INPUTS_QUERY($address: HexEncoded!, $offset: BlockOffset!) {
  block(offset: $offset) { height hash ledgerParameters contractZswapState(address: $address) }
  contract(address: $address, offset: $offset) { state stateAt { height hash } }
}`;

const ZSWAP_EVENTS_QUERY = `query ZSWAP_EVENTS_QUERY($offset: BlockOffset!) {
  block(offset: $offset) { height hash transactions { zswapLedgerEvents { raw } } }
}`;

// `unshieldedBalances` is on every action type, so it needs no fragment.
const CONTRACT_ACTIONS_QUERY = `query CONTRACT_ACTIONS_QUERY($address: HexEncoded!, $limit: Int) {
  contract(address: $address) {
    actions(limit: $limit) {
      __typename
      ... on ContractCall { entryPoint }
      unshieldedBalances { tokenType amount }
      transaction {
        hash
        block { height hash timestamp }
        ... on RegularTransaction {
          identifiers zswapStartIndex zswapEndIndex transactionResult { status }
        }
      }
    }
  }
}`;

const KINDS: ReadonlyMap<unknown, ContractAction['kind']> = new Map<
  unknown,
  ContractAction['kind']
>([
  ['ContractDeploy', 'deploy'],
  ['ContractCall', 'call'],
  ['ContractUpdate', 'update'],
]);

// A `Map`, so a status such as "constructor" finds nothing on the prototype.
const RESULTS: ReadonlyMap<unknown, TransactionResult> = new Map<unknown, TransactionResult>([
  ['SUCCESS', 'succeeded'],
  ['PARTIAL_SUCCESS', 'partly-failed'],
  ['FAILURE', 'failed'],
]);

const HASH = /^[0-9a-fA-F]{64}$/;

const malformed = (): never => {
  throw new IndexerUnreachableError('response');
};

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return malformed();
  return (value as Data)[key];
}

function blockRef(value: unknown): BlockRef {
  const height = field(value, 'height');
  const hash = field(value, 'hash');
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < 0) return malformed();
  if (typeof hash !== 'string' || !HASH.test(hash)) return malformed();
  return { height, hash: hash.toLowerCase() };
}

const bytesOf = (value: unknown): Uint8Array => decodeHex(value) ?? malformed();

/** Reads the head, then `document` at its hash. `undefined` before the indexer's first block. */
async function atHead(
  endpoint: Endpoint,
  document: string,
  variables: Data,
  options?: CallOptions,
): Promise<{ readonly head: BlockRef; readonly data: Data } | undefined> {
  const answer = (await query(endpoint, HEAD_QUERY, {}, options)).block;
  if (answer === null) return undefined;
  const head = blockRef(answer);
  const offset = { hash: head.hash };
  const data = await query(endpoint, document, { ...variables, offset }, options);
  if (blockRef(data.block).hash !== head.hash) return malformed();
  return { head, data };
}

/** An indexer with no block yet is unreachable: nothing can be built on it. */
export async function readLedgerParameters(
  endpoint: Endpoint,
  options?: CallOptions,
): Promise<LedgerParametersRead> {
  const head = (await query(endpoint, LEDGER_PARAMETERS_QUERY, {}, options)).block;
  return { bytes: bytesOf(field(head, 'ledgerParameters')), block: blockRef(head) };
}

export async function readCallInputs(
  endpoint: Endpoint,
  address: ContractAddress,
  options?: CallOptions,
): Promise<CallInputs | undefined> {
  const { head, data } =
    (await atHead(endpoint, CALL_INPUTS_QUERY, { address }, options)) ?? malformed();
  const zswap = field(data.block, 'contractZswapState');
  // Only both `null` is "no contract". One `null` alone fails below.
  if (data.contract === null && zswap === null) return undefined;
  const bytes = bytesOf(field(data.contract, 'state'));
  return {
    state: { address, bytes, block: blockRef(field(data.contract, 'stateAt')) },
    ledgerParameters: bytesOf(field(data.block, 'ledgerParameters')),
    zswapChainState: bytesOf(zswap),
    block: head,
  };
}

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : malformed());

export async function readZswapEvents(
  endpoint: Endpoint,
  at: BlockRef,
  options?: CallOptions,
): Promise<readonly Uint8Array[] | undefined> {
  const data = await query(endpoint, ZSWAP_EVENTS_QUERY, { offset: { hash: at.hash } }, options);
  if (data.block === null) return undefined;
  if (blockRef(data.block).hash !== at.hash.toLowerCase()) return malformed();
  return list(field(data.block, 'transactions')).flatMap((tx) =>
    list(field(tx, 'zswapLedgerEvents')).map((event) => bytesOf(field(event, 'raw'))),
  );
}

const DECIMAL = /^(0|[1-9][0-9]*)$/;

function count(value: unknown): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && DECIMAL.test(value)) return BigInt(value);
  return malformed();
}

function hexText(value: unknown): string {
  return typeof value === 'string' && HASH.test(value) ? value.toLowerCase() : malformed();
}

function contractAction(value: unknown): ContractAction {
  const kind = KINDS.get(field(value, '__typename')) ?? malformed();
  const entryPoint = kind === 'call' ? field(value, 'entryPoint') : undefined;
  if (kind === 'call' && typeof entryPoint !== 'string') return malformed();
  const tx = field(value, 'transaction');
  const block = field(tx, 'block');
  const time = field(block, 'timestamp');
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) return malformed();
  const balances = new Map<string, bigint>();
  for (const entry of list(field(value, 'unshieldedBalances'))) {
    balances.set(hexText(field(entry, 'tokenType')), count(field(entry, 'amount')));
  }
  return {
    kind,
    entryPoint: typeof entryPoint === 'string' ? entryPoint : undefined,
    hash: hexText(field(tx, 'hash')),
    ids: list(field(tx, 'identifiers')).map((id) =>
      typeof id === 'string' && /^[0-9a-fA-F]+$/.test(id) ? id.toLowerCase() : malformed(),
    ),
    block: blockRef(block),
    time,
    result: RESULTS.get(field(field(tx, 'transactionResult'), 'status')) ?? malformed(),
    zswap: { start: count(field(tx, 'zswapStartIndex')), end: count(field(tx, 'zswapEndIndex')) },
    unshieldedBalances: balances,
  };
}

/** The indexer lists newest first. */
export async function readContractActions(
  endpoint: Endpoint,
  address: ContractAddress,
  limit: number,
  options?: CallOptions,
): Promise<readonly ContractAction[] | undefined> {
  const data = await query(endpoint, CONTRACT_ACTIONS_QUERY, { address, limit }, options);
  if (data.contract === null) return undefined;
  const actions = list(field(data.contract, 'actions')).map(contractAction);
  if (actions.length > limit) return malformed();
  return actions;
}

export interface IndexerStateRead {
  /** The latest block that the indexer holds, `undefined` before its first block. */
  readonly head: BlockRef | undefined;
  readonly state: ContractState | undefined;
}

export async function readContractState(
  endpoint: Endpoint,
  address: ContractAddress,
  options?: CallOptions,
): Promise<IndexerStateRead> {
  const read = await atHead(endpoint, CONTRACT_STATE_QUERY, { address }, options);
  if (read === undefined) return { head: undefined, state: undefined };
  const { head, data } = read;
  if (!('contract' in data)) return malformed();
  if (data.contract === null) return { head, state: undefined };
  const bytes = bytesOf(field(data.contract, 'state'));
  return { head, state: { address, bytes, block: blockRef(field(data.contract, 'stateAt')) } };
}

/** The indexer holds final blocks only, so a found transaction is `final`. */
export async function readTransaction(
  endpoint: Endpoint,
  id: TransactionId,
  options?: CallOptions,
): Promise<TransactionStatus | undefined> {
  const data = await query(endpoint, TX_ID_QUERY, { offset: { identifier: id } }, options);
  const found = data.transactions;
  if (!Array.isArray(found)) return malformed();
  // Only a regular transaction has identifiers. The first one is the match.
  const kinds = found.map((tx) => field(tx, '__typename'));
  if (kinds.some((kind) => typeof kind !== 'string')) return malformed();
  const match: unknown = found[kinds.indexOf('RegularTransaction')];
  if (match === undefined) return undefined;
  const status = field(field(match, 'transactionResult'), 'status');
  const result = RESULTS.get(status);
  if (result === undefined) return malformed();
  return { id, level: 'final', block: blockRef(field(match, 'block')), result };
}

export async function readLatestBlockTime(
  endpoint: Endpoint,
  options?: CallOptions,
): Promise<number | undefined> {
  const block = (await query(endpoint, HEAD_TIME_QUERY, {}, options)).block;
  if (block === null) return undefined;
  const time = field(block, 'timestamp');
  return typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 ? time : malformed();
}

export async function readUnshieldedOutputs(
  endpoint: Endpoint,
  id: TransactionId,
  options?: CallOptions,
): Promise<readonly UnshieldedOutput[] | undefined> {
  const data = await query(
    endpoint,
    UNSHIELDED_OUTPUTS_QUERY,
    { offset: { identifier: id } },
    options,
  );
  const found = list(data.transactions);
  const match = found.find((tx) => field(tx, '__typename') === 'RegularTransaction');
  if (match === undefined) return undefined;
  return list(field(match, 'unshieldedCreatedOutputs')).map((output) => {
    const owner = field(output, 'owner');
    const outputNo = field(output, 'outputIndex');
    if (
      typeof owner !== 'string' ||
      typeof outputNo !== 'number' ||
      !Number.isSafeInteger(outputNo)
    ) {
      return malformed();
    }
    return {
      owner,
      color: hexText(field(output, 'tokenType')),
      value: count(field(output, 'value')),
      intentHash: hexText(field(output, 'intentHash')),
      outputNo,
    };
  });
}

export interface ReadOptions {
  /** The indexer's GraphQL endpoint over HTTP. */
  readonly indexerUrl: string;
  /**
   * The node's JSON-RPC endpoint over HTTP. Without it, state reads use the indexer only. A state
   * from the indexer has the block where it last changed. A state from the node has the node's
   * best block, and that block can still be reverted.
   */
  readonly nodeUrl?: string;
  readonly http: (request: HttpRequest) => Promise<HttpResponse>;
  /** For each indexer request, and for the whole node read. Default: 10,000. */
  readonly requestTimeoutMs?: number;
}

export interface StateRead {
  readonly state: ContractState | undefined;
  /** `true` when the state came from the node. */
  readonly fromNode: boolean;
  readonly indexerHead: BlockRef | undefined;
  /** The block of the node's answer, also when the indexer's state wins. */
  readonly nodeBlock: BlockRef | undefined;
}

export interface Reads extends Pick<
  Indexer,
  | 'contractState'
  | 'transaction'
  | 'latestBlockTime'
  | 'ledgerParameters'
  | 'callInputs'
  | 'zswapEvents'
  | 'contractActions'
  | 'unshieldedOutputs'
> {
  /** `contractState` with where the state came from. */
  readState(address: ContractAddress, options?: CallOptions): Promise<StateRead>;
}

export function createReads(options: ReadOptions): Reads {
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const indexer: Endpoint = { url: options.indexerUrl, http: options.http, timeoutMs };
  const node: Endpoint | undefined =
    options.nodeUrl === undefined
      ? undefined
      : { url: options.nodeUrl, http: options.http, timeoutMs };
  async function readState(address: ContractAddress, call?: CallOptions): Promise<StateRead> {
    if (node === undefined) {
      const { head, state } = await readContractState(indexer, address, call);
      return { state, fromNode: false, indexerHead: head, nodeBlock: undefined };
    }
    const nodeCall = ownSignal(call?.signal);
    try {
      const [fromIndexer, fromNode] = await Promise.all([
        readContractState(indexer, address, call),
        readNodeState(node, address, { signal: nodeCall.signal }),
      ]);
      const state = mergeState(address, fromIndexer, fromNode);
      // The merge gives the indexer's own object unless the node wins.
      const nodeWon = state !== undefined && state !== fromIndexer.state;
      return {
        state,
        fromNode: nodeWon,
        indexerHead: fromIndexer.head,
        nodeBlock: fromNode?.block,
      };
    } finally {
      // Also stops the node read when the indexer fails first.
      nodeCall.abort();
      nodeCall.dispose();
    }
  }
  return {
    readState,
    contractState: async (address, call) => (await readState(address, call)).state,
    transaction: (id, call) => readTransaction(indexer, id, call),
    latestBlockTime: (call) => readLatestBlockTime(indexer, call),
    // The node has no parameters or Zswap state, so these reads never use it.
    ledgerParameters: (call) => readLedgerParameters(indexer, call),
    callInputs: (address, call) => readCallInputs(indexer, address, call),
    zswapEvents: (block, call) => readZswapEvents(indexer, block, call),
    contractActions: (address, limit, call) => readContractActions(indexer, address, limit, call),
    unshieldedOutputs: (id, call) => readUnshieldedOutputs(indexer, id, call),
  };
}
