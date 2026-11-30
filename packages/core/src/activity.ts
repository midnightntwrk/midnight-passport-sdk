import type { FinishedPayment, PendingPayment } from './coins/journal.js';
import type { CoinStore } from './coins/store.js';
import { toHex } from './hex.js';
import { PassportError } from './passport-error.js';
import type { BlockRef, CallOptions, ContractAddress, TransactionId } from './seams/common.js';
import { MAX_CONTRACT_ACTIONS, type ContractAction, type Indexer } from './seams/indexer.js';
import type { TransactionResult } from './seams/transaction.js';

export type ActivityKind =
  | 'created'
  | 'updated'
  | 'deposit'
  | 'send'
  | 'owner-key'
  | 'grant-issued'
  | 'grant-revoked'
  | 'encryption-key'
  | 'other';

export type ActivityAmount =
  | {
      readonly known: true;
      readonly shielded: boolean;
      /** Lowercase hex. */
      readonly color: string;
      readonly value: bigint;
    }
  | { readonly known: false; readonly shielded: boolean };

export interface ActivityRecord {
  readonly kind: ActivityKind;
  /** The circuit of a call. */
  readonly entryPoint: string | undefined;
  readonly status: TransactionResult | 'in-progress';
  /** `undefined` for a send in progress. */
  readonly hash: string | undefined;
  readonly ids: readonly TransactionId[];
  readonly block: BlockRef | undefined;
  /** Epoch milliseconds: the block time, or the start of a send in progress. */
  readonly at: number;
  /** Set for a deposit or a send only. */
  readonly amount: ActivityAmount | undefined;
}

type PendingRead = Pick<
  PendingPayment,
  'kind' | 'color' | 'amount' | 'startedAt' | 'transactionIds'
>;

/** `pendingPayments` and `finishedPayments` of the account. With no journal, both give `[]`. */
export interface PaymentsRead {
  pending(): Promise<readonly PendingRead[]>;
  finished(): Promise<
    readonly Pick<FinishedPayment, 'color' | 'amount' | 'transactionId' | 'transactionIds'>[]
  >;
}

/** Pass it back as given. */
export interface ActivityCursor {
  readonly hash: string;
  readonly depth: number;
}

export interface ActivityInput {
  readonly address: ContractAddress;
  readonly indexer: Pick<Indexer, 'contractActions'>;
  readonly store: Pick<CoinStore, 'coins'>;
  readonly payments?: PaymentsRead;
  /** Actions per page, from 1 to 100. Default: 20. A page can hold fewer records. */
  readonly limit?: number;
  /** The `next` of the page before. Sends in progress are on the first page only. */
  readonly before?: ActivityCursor;
  readonly options?: CallOptions;
}

export interface ActivityPage {
  /** Newest first. */
  readonly records: readonly ActivityRecord[];
  /** `undefined` at the start of the history, or when the page is `truncated`. */
  readonly next: ActivityCursor | undefined;
  /** `true` when older actions exist that no read can reach: the indexer gives the newest 500. */
  readonly truncated: boolean;
}

/** Nothing is at the address on the indexer, or it is not indexed yet. */
export class AccountNotFoundError extends PassportError {
  readonly _tag = 'AccountNotFoundError';
  readonly code = 'ACCOUNT_NOT_FOUND';

  constructor() {
    super('The indexer shows no account at the address.');
    this.name = 'AccountNotFoundError';
  }
}

const KINDS: readonly (readonly [string, ActivityKind])[] = [
  ['deposit_', 'deposit'],
  ['withdraw_', 'send'],
  // Both bootstrap modes: `activate_initial_device_with_*` and `activate_initial_passkey`.
  ['activate_initial_', 'owner-key'],
  ['add_device_', 'owner-key'],
  ['remove_device_', 'owner-key'],
  ['recover_finalise', 'owner-key'],
  ['issue_grant_', 'grant-issued'],
  ['revoke_grant_', 'grant-revoked'],
  ['revoke_all_grants_', 'grant-revoked'],
  ['rotate_enc_key_', 'encryption-key'],
];

const kindOf = (action: ContractAction): ActivityKind => {
  if (action.kind === 'deploy') return 'created';
  if (action.kind === 'update') return 'updated';
  const circuit = action.entryPoint ?? '';
  return KINDS.find(([prefix]) => circuit.startsWith(prefix))?.[1] ?? 'other';
};

const isAppend = (action: ContractAction): boolean =>
  (action.entryPoint ?? '').startsWith('append_inbox_');

/**
 * A birth is a deploy, its activation, and its updates. An activation right after the deploy,
 * and an update right after one of these, add to that record. The change entry of a shielded
 * send is part of the send.
 */
function hidden(action: ContractAction, older: ContractAction | undefined): boolean {
  const circuit = action.entryPoint ?? '';
  if (isAppend(action)) return true;
  if (older === undefined) return false;
  if (circuit.startsWith('activate_initial_')) return older.kind === 'deploy';
  const birthLike =
    older.kind !== 'call' || (older.entryPoint ?? '').startsWith('activate_initial_');
  return action.kind === 'update' && birthLike;
}

/** The one color whose unshielded balance changed, and by how much. */
function balanceChange(action: ContractAction, older: ReadonlyMap<string, bigint>): ActivityAmount {
  const changed: ActivityAmount[] = [];
  for (const color of new Set([...older.keys(), ...action.unshieldedBalances.keys()])) {
    const delta = (action.unshieldedBalances.get(color) ?? 0n) - (older.get(color) ?? 0n);
    const value = delta < 0n ? -delta : delta;
    if (value !== 0n) changed.push({ known: true, shielded: false, color, value });
  }
  const [only] = changed;
  return changed.length === 1 && only !== undefined ? only : { known: false, shielded: false };
}

interface SentAmount {
  readonly color: Uint8Array;
  readonly amount: bigint;
}

interface Context {
  readonly held: readonly { readonly color: string; readonly value: bigint; readonly at: bigint }[];
  readonly sent: ReadonlyMap<TransactionId, SentAmount>;
}

function amountOf(
  action: ContractAction,
  older: ContractAction | undefined,
  context: Context,
): ActivityAmount | undefined {
  const circuit = action.entryPoint ?? '';
  const shielded =
    circuit.startsWith('deposit_shielded') || circuit.startsWith('withdraw_shielded');
  const kind = kindOf(action);
  const unknown = { known: false, shielded } as const;
  if (kind !== 'deposit' && kind !== 'send') return undefined;
  // A deposit or a send always has an older action: the deploy at least.
  if (!shielded)
    return older === undefined ? unknown : balanceChange(action, older.unshieldedBalances);
  if (kind === 'send') {
    const send = action.ids.map((id) => context.sent.get(id)).find((s) => s !== undefined);
    return send ? { known: true, shielded, color: toHex(send.color), value: send.amount } : unknown;
  }
  // A held coin's tree position is in the range of the transaction that made it.
  const { start, end } = action.zswap;
  const coin = context.held.find((c) => c.at >= start && c.at < end);
  return coin === undefined
    ? unknown
    : { known: true, shielded, color: coin.color, value: coin.value };
}

const recordOf = (
  action: ContractAction,
  amount: ActivityAmount | undefined,
  appended: readonly TransactionId[],
): ActivityRecord => ({
  kind: kindOf(action),
  entryPoint: action.entryPoint,
  status: action.result,
  hash: action.hash,
  ids: [...action.ids, ...appended],
  block: action.block,
  at: action.time,
  amount,
});

const pendingRecord = (send: PendingRead): ActivityRecord => ({
  kind: 'send',
  entryPoint: undefined,
  status: 'in-progress',
  hash: undefined,
  ids: send.transactionIds,
  block: undefined,
  at: send.startedAt,
  amount: {
    known: true,
    shielded: send.kind === 'shielded',
    color: toHex(send.color),
    value: send.amount,
  },
});

/**
 * One page of the account's activity. An unreachable indexer rejects with
 * `IndexerUnreachableError`, and no account with `AccountNotFoundError`; a read never gives an
 * empty page for either. A cursor that newer actions pushed out of reach is a `RangeError`:
 * read from the start.
 */
export async function readActivity(input: ActivityInput): Promise<ActivityPage> {
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('limit must be an integer from 1 to 100.');
  }
  const { before } = input;
  const [pending, finished] = await Promise.all([
    input.payments?.pending() ?? [],
    input.payments?.finished() ?? [],
  ]);
  // The indexer has no cursor, so a page reads from the newest down. New actions push the
  // cursor down, so a window that ends too soon grows.
  let asked = Math.min(
    before === undefined ? limit + 1 : before.depth + limit + 1,
    MAX_CONTRACT_ACTIONS,
  );
  let actions: readonly ContractAction[];
  let from: number;
  let ends: boolean;
  for (;;) {
    const read = await input.indexer.contractActions(input.address, asked, input.options);
    if (read === undefined) throw new AccountNotFoundError();
    actions = read;
    from = before === undefined ? 0 : actions.findIndex((a) => a.hash === before.hash) + 1;
    const placed = before === undefined || from > 0;
    const enough = from + limit + 1 <= actions.length || actions.at(-1)?.kind === 'deploy';
    // Fewer than asked, or the most that it gives: the indexer has no older action to give.
    ends = actions.length < asked || asked === MAX_CONTRACT_ACTIONS;
    if ((placed && enough) || ends) break;
    asked = Math.min(asked * 2, MAX_CONTRACT_ACTIONS);
  }
  if (before !== undefined && from === 0) {
    throw new RangeError('The cursor is out of reach. Read from the start.');
  }
  const context: Context = {
    held: input.store
      .coins()
      .flatMap((coin) =>
        coin.state !== 'candidate' && coin.mtIndex !== undefined
          ? [{ color: toHex(coin.color), value: coin.value, at: coin.mtIndex }]
          : [],
      ),
    // A spend can be on chain while its change entry is still open in the journal.
    sent: new Map<TransactionId, SentAmount>([
      ...pending.flatMap((s) => s.transactionIds.map((id) => [id, s] as const)),
      ...finished.flatMap((s) =>
        s.transactionId === undefined ? [] : [[s.transactionId, s] as const],
      ),
    ]),
  };
  // The append of a change entry is newer than its spend, so it is in the window too.
  const appended = new Map<TransactionId, readonly TransactionId[]>();
  for (const send of finished) {
    if (send.transactionId === undefined) continue;
    const own = new Set(send.transactionIds);
    const appends = actions.filter((a) => isAppend(a) && a.ids.some((id) => own.has(id)));
    appended.set(
      send.transactionId,
      appends.flatMap((a) => a.ids),
    );
  }
  const records: ActivityRecord[] = [];
  const onChain = new Set(actions.flatMap((a) => a.ids));
  if (before === undefined) {
    for (const send of pending) {
      if (!send.transactionIds.some((id) => onChain.has(id))) records.push(pendingRecord(send));
    }
  }
  const to = Math.min(from + limit, actions.length);
  for (let i = from; i < to; i++) {
    const action = actions[i];
    if (action === undefined || hidden(action, actions[i + 1])) continue;
    const appends = action.ids.flatMap((id) => appended.get(id) ?? []);
    records.push(recordOf(action, amountOf(action, actions[i + 1], context), appends));
  }
  // Only the deploy is the start. Without it in reach, older actions are out of reach.
  const atStart = actions.at(-1)?.kind === 'deploy';
  const truncated = !atStart && ends && to + 1 >= actions.length;
  const last = actions[to - 1];
  return {
    records,
    next:
      to < actions.length && !truncated && last !== undefined
        ? { hash: last.hash, depth: to }
        : undefined,
    truncated,
  };
}
