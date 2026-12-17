import { toHex } from '../hex.js';
import type { CoinDescription } from '../inbox/entry.js';
import { ascii } from '../bytes.js';
import { PassportError } from '../passport-error.js';
import type { ContractAddress, TransactionId } from '../seams/common.js';
import type { LocalStore } from '../seams/platform.js';
import {
  asciiJson,
  decimalBelow,
  isRecord,
  lowerHex,
  scopeKey,
  type CoinStore,
  type CoinStoreScope,
  type HeldCoin,
} from './store.js';

declare const crypto: { getRandomValues(bytes: Uint8Array): Uint8Array };

/** The step that an unfinished send is at. */
export type PaymentStep =
  'intent' | 'sent' | 'change-sealed' | 'append-sent' | 'deposit-sent' | 'return-sent';

/**
 * `not-spent`: the transaction is final but its call failed, so the coin is still held.
 * `returned`: a payment to an account went back into the payer's account.
 */
export type PaymentOutcome = 'sent' | 'not-spent' | 'refused' | 'expired' | 'returned';

/** A payment to an account: the send pays `wallet`, then that wallet deposits into `account`. */
export interface PaymentRelay {
  readonly account: ContractAddress;
  /** The wallet's address, whose key the local store holds until the entry ends. */
  readonly wallet: string;
}

export type PaymentIntent =
  | {
      readonly kind: 'unshielded';
      readonly color: Uint8Array;
      readonly amount: bigint;
      readonly recipient: string;
      readonly relay?: PaymentRelay;
    }
  | {
      readonly kind: 'shielded';
      readonly color: Uint8Array;
      readonly amount: bigint;
      readonly recipient: string;
      readonly input: HeldCoin;
    };

interface PaymentBase {
  /** Stable across restarts. */
  readonly id: string;
  readonly kind: 'unshielded' | 'shielded';
  readonly color: Uint8Array;
  /** What the recipient gets. */
  readonly amount: bigint;
  /** The address text that the caller gave. */
  readonly recipient: string;
  /** Epoch milliseconds. */
  readonly startedAt: number;
}

export interface PendingPayment extends PaymentBase {
  readonly step: PaymentStep;
  /** The indexer must pass this time before an absent attempt can be ruled out. */
  readonly deadline?: number | undefined;
  /** Every payment of the spend so far. */
  readonly transactionIds: readonly TransactionId[];
}

export interface FinishedPayment extends PaymentBase {
  readonly outcome: PaymentOutcome;
  /** The spend that succeeded: `undefined` unless the outcome is `sent`. */
  readonly transactionId: TransactionId | undefined;
  /** Every payment of the send, the spend's and the append's. */
  readonly transactionIds: readonly TransactionId[];
  readonly finishedAt: number;
}

export interface PaymentAttempt {
  readonly id: TransactionId;
  /** Epoch milliseconds. After it, and with no block that holds it, the payment cannot land. */
  readonly deadline: number;
}

/** A deposit of the relayed value, into the payee's account or back into the payer's. */
export interface DepositAttempt extends PaymentAttempt {
  readonly to: 'payee' | 'payer';
}

/** `change` is what the circuit gave for this build. */
export interface SpendAttempt extends PaymentAttempt {
  readonly change: CoinDescription | undefined;
}

export interface JournalEntry {
  readonly id: string;
  readonly intent: PaymentIntent;
  readonly startedAt: number;
  readonly attempts: readonly SpendAttempt[];
  /** The spend that landed, and the change's tree position. */
  readonly landed: { readonly id: TransactionId; readonly mtIndex: bigint | undefined } | undefined;
  /** The sealed change entry, exactly as the append sends it. */
  readonly entry: Uint8Array | undefined;
  readonly appends: readonly PaymentAttempt[];
  /** Only a relayed payment has deposits. */
  readonly deposits: readonly DepositAttempt[];
  readonly outcome: PaymentOutcome | undefined;
  readonly finishedAt: number | undefined;
}

function paymentDeadline(entry: JournalEntry): number | undefined {
  const attempts =
    entry.landed === undefined ? entry.attempts : [...entry.appends, ...entry.deposits];
  if (attempts.length === 0) return undefined;
  return Math.max(...attempts.map((attempt) => attempt.deadline));
}

/** One send at a time for each account: finish or reconcile the open one first. */
export class PaymentPendingError extends PassportError {
  readonly _tag = 'PaymentPendingError';
  readonly code = 'PAYMENT_PENDING';
  readonly payment: string;

  readonly deadline: number | undefined;

  constructor(payment: string | JournalEntry, cause?: unknown) {
    const deadline = typeof payment === 'string' ? undefined : paymentDeadline(payment);
    super(
      deadline === undefined
        ? 'A send of this account is not finished yet. Reconcile it first.'
        : `Reconcile the pending payment before retrying. If absent, wait for an indexed block after ${new Date(deadline).toUTCString()}.`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'PaymentPendingError';
    this.payment = typeof payment === 'string' ? payment : payment.id;
    this.deadline = deadline;
  }
}

export class PaymentJournalFormatError extends PassportError {
  readonly _tag = 'PaymentJournalFormatError';
  readonly code = 'PAYMENT_JOURNAL_FORMAT';

  constructor() {
    super('The saved payment journal is damaged or has an unknown version.');
    this.name = 'PaymentJournalFormatError';
  }
}

/** Each write saves the whole journal before it resolves. One writer per scope. */
export interface PaymentJournal {
  entries(): readonly JournalEntry[];
  /** The entry that blocks the next send. A relay whose send landed holds no coin of the account. */
  open(): JournalEntry | undefined;
  begin(intent: PaymentIntent): Promise<JournalEntry>;
  /** Call before the submit of each payment. */
  attempt(entry: string, attempt: SpendAttempt): Promise<void>;
  /** `mtIndex` is the change's tree position, `undefined` when there is no change. */
  landed(entry: string, id: TransactionId, mtIndex: bigint | undefined): Promise<void>;
  sealed(entry: string, bytes: Uint8Array): Promise<void>;
  /** Call before the submit of each append payment. */
  appendAttempt(entry: string, attempt: PaymentAttempt): Promise<void>;
  /** Call before the submit of each deposit payment. */
  depositAttempt(entry: string, attempt: DepositAttempt): Promise<void>;
  finish(entry: string, outcome: PaymentOutcome): Promise<void>;
}

const FORMAT = 1;

/** The change that a landed entry holds, with its position. */
export function landedChange(entry: JournalEntry): HeldCoin | undefined {
  const { landed } = entry;
  const change = entry.attempts.find((a) => a.id === landed?.id)?.change;
  if (change === undefined || landed?.mtIndex === undefined) return undefined;
  return { ...change, mtIndex: landed.mtIndex };
}

/** Idempotent, so a restart can run it after a store write that did not happen. */
export function replayJournal(journal: Pick<PaymentJournal, 'entries'>, store: CoinStore): void {
  for (const entry of journal.entries()) {
    if (entry.landed === undefined || entry.intent.kind !== 'shielded') continue;
    store.markSpent(entry.intent.input);
    const change = landedChange(entry);
    if (change !== undefined) store.hold(change, change.mtIndex);
  }
}

function stepOf(entry: JournalEntry): PaymentStep {
  const last = entry.deposits.at(-1);
  if (last) return last.to === 'payee' ? 'deposit-sent' : 'return-sent';
  if (entry.appends.length > 0) return 'append-sent';
  if (entry.entry !== undefined) return 'change-sealed';
  return entry.attempts.length > 0 ? 'sent' : 'intent';
}

const relayLanded = (entry: JournalEntry): boolean =>
  entry.intent.kind === 'unshielded' &&
  entry.intent.relay !== undefined &&
  entry.landed !== undefined;

/** A damaged journal throws `PaymentJournalFormatError`. */
export async function loadPaymentJournal(
  local: LocalStore,
  scope: CoinStoreScope,
  now: () => number = Date.now,
): Promise<PaymentJournal> {
  const key = scopeKey('journal', scope);
  const saved = await local.get(key);
  let entries: JournalEntry[] = saved === undefined ? [] : parse(saved);
  const find = (id: string): JournalEntry => {
    const entry = entries.find((e) => e.id === id && e.outcome === undefined);
    if (entry === undefined) throw new RangeError('No open journal entry has this id.');
    return entry;
  };
  const write = async (id: string, change: (entry: JournalEntry) => JournalEntry) => {
    const next = change(find(id));
    const all = entries.map((e) => (e.id === id ? next : e));
    await local.set(key, serialize(all));
    entries = all;
  };
  const open = () => entries.find((e) => e.outcome === undefined && !relayLanded(e));
  return {
    entries: () => entries,
    open,
    async begin(intent) {
      const pending = open();
      if (pending !== undefined) throw new PaymentPendingError(pending);
      const entry: JournalEntry = {
        id: toHex(crypto.getRandomValues(new Uint8Array(16))),
        intent,
        startedAt: now(),
        attempts: [],
        landed: undefined,
        entry: undefined,
        appends: [],
        deposits: [],
        outcome: undefined,
        finishedAt: undefined,
      };
      const all = [...entries, entry];
      await local.set(key, serialize(all));
      entries = all;
      return entry;
    },
    attempt: (id, attempt) =>
      write(id, (e) => {
        checkChange(e.intent, attempt.change);
        return { ...e, attempts: [...e.attempts, attempt] };
      }),
    landed: (id, tx, mtIndex) =>
      write(id, (e) => {
        const attempt = e.attempts.find((a) => a.id === tx);
        if (attempt === undefined) throw new RangeError('No attempt of this entry has this id.');
        if ((attempt.change === undefined) !== (mtIndex === undefined)) {
          throw new RangeError('A change coin needs its tree position, and only a change coin.');
        }
        return { ...e, landed: { id: tx, mtIndex } };
      }),
    sealed: (id, bytes) =>
      write(id, (e) => {
        if (bytes.length !== 192) throw new RangeError('An inbox entry is 192 bytes.');
        return { ...e, entry: bytes.slice() };
      }),
    appendAttempt: (id, attempt) => write(id, (e) => ({ ...e, appends: [...e.appends, attempt] })),
    depositAttempt: (id, attempt) =>
      write(id, (e) => ({ ...e, deposits: [...e.deposits, attempt] })),
    finish: (id, outcome) => write(id, (e) => ({ ...e, outcome, finishedAt: now() })),
  };
}

function checkChange(intent: PaymentIntent, change: CoinDescription | undefined): void {
  const left = intent.kind === 'shielded' ? intent.input.value - intent.amount : 0n;
  const fits =
    change === undefined
      ? left === 0n
      : intent.kind === 'shielded' &&
        change.value === left &&
        toHex(change.color) === toHex(intent.color) &&
        toHex(change.nonce) !== toHex(intent.input.nonce);
  if (!fits) throw new RangeError('The change is not what the input keeps after the amount.');
}

const base = (e: JournalEntry): PaymentBase => ({
  id: e.id,
  kind: e.intent.kind,
  color: e.intent.color.slice(),
  amount: e.intent.amount,
  recipient: e.intent.recipient,
  startedAt: e.startedAt,
});

export async function pendingPayments(
  local: LocalStore,
  scope: CoinStoreScope,
): Promise<readonly PendingPayment[]> {
  const journal = await loadPaymentJournal(local, scope);
  return journal
    .entries()
    .filter((e) => e.outcome === undefined)
    .map((e) => ({
      ...base(e),
      step: stepOf(e),
      deadline: paymentDeadline(e),
      transactionIds: [...e.attempts, ...e.appends, ...e.deposits].map((a) => a.id),
    }));
}

export async function finishedPayments(
  local: LocalStore,
  scope: CoinStoreScope,
): Promise<readonly FinishedPayment[]> {
  const journal = await loadPaymentJournal(local, scope);
  return journal.entries().flatMap((e) =>
    e.outcome === undefined || e.finishedAt === undefined
      ? []
      : [
          {
            ...base(e),
            outcome: e.outcome,
            transactionId: e.landed?.id,
            transactionIds: [...e.attempts, ...e.appends, ...e.deposits].map((a) => a.id),
            finishedAt: e.finishedAt,
          },
        ],
  );
}

const coinRow = (coin: CoinDescription) => ({
  nonce: toHex(coin.nonce),
  color: toHex(coin.color),
  value: String(coin.value),
});

function serialize(entries: readonly JournalEntry[]): Uint8Array {
  const rows = entries.map((e) => ({
    id: e.id,
    kind: e.intent.kind,
    color: toHex(e.intent.color),
    amount: String(e.intent.amount),
    recipient: e.intent.recipient,
    ...(e.intent.kind === 'unshielded' && e.intent.relay ? { relay: e.intent.relay } : {}),
    ...(e.intent.kind === 'shielded'
      ? { input: { ...coinRow(e.intent.input), mtIndex: String(e.intent.input.mtIndex) } }
      : {}),
    startedAt: e.startedAt,
    attempts: e.attempts.map((a) => ({
      id: a.id,
      deadline: a.deadline,
      ...(a.change ? { change: coinRow(a.change) } : {}),
    })),
    ...(e.landed
      ? {
          landed: {
            id: e.landed.id,
            ...(e.landed.mtIndex === undefined ? {} : { mtIndex: String(e.landed.mtIndex) }),
          },
        }
      : {}),
    ...(e.entry ? { entry: toHex(e.entry) } : {}),
    appends: e.appends.map((a) => ({ id: a.id, deadline: a.deadline })),
    ...(e.deposits.length > 0
      ? { deposits: e.deposits.map((a) => ({ id: a.id, deadline: a.deadline, to: a.to })) }
      : {}),
    ...(e.outcome ? { outcome: e.outcome, finishedAt: e.finishedAt } : {}),
  }));
  // The recipient is the only free text; JSON escapes anything outside ASCII.
  return ascii(JSON.stringify({ version: FORMAT, entries: rows }).replace(/[^\x20-\x7e]/g, esc));
}

const esc = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;

function parse(bytes: Uint8Array): JournalEntry[] {
  const value = asciiJson(bytes);
  if (value?.version !== FORMAT) fail();
  return list(record(value).entries).map(parseEntry);
}

function parseEntry(row: unknown): JournalEntry {
  const r = record(row);
  const kind = r.kind === 'shielded' || r.kind === 'unshielded' ? r.kind : fail();
  const common = {
    color: word(r.color),
    amount: big(r.amount, 128),
    recipient: str(r.recipient),
  };
  const intent: PaymentIntent =
    kind === 'shielded'
      ? { kind, ...common, input: { ...coin(r.input), mtIndex: big(record(r.input).mtIndex, 64) } }
      : { kind, ...common, ...(r.relay === undefined ? {} : { relay: relayOf(r.relay) }) };
  const landed = r.landed === undefined ? undefined : record(r.landed);
  const outcome = r.outcome === undefined ? undefined : outcomeOf(r.outcome);
  return {
    id: str(r.id),
    intent,
    startedAt: num(r.startedAt),
    attempts: list(r.attempts).map((a) => {
      const at = record(a);
      return { ...attempt(at), change: at.change === undefined ? undefined : coin(at.change) };
    }),
    landed: landed && {
      id: str(landed.id),
      mtIndex: landed.mtIndex === undefined ? undefined : big(landed.mtIndex, 64),
    },
    entry: r.entry === undefined ? undefined : hex(r.entry, 192),
    appends: list(r.appends).map((a) => attempt(record(a))),
    deposits: r.deposits === undefined ? [] : list(r.deposits).map((a) => deposit(record(a))),
    outcome,
    finishedAt: outcome === undefined ? undefined : num(r.finishedAt),
  };
}

const isOutcome = (v: unknown): v is PaymentOutcome =>
  v === 'sent' || v === 'not-spent' || v === 'refused' || v === 'expired' || v === 'returned';
const outcomeOf = (v: unknown): PaymentOutcome => (isOutcome(v) ? v : fail());
const fail = (): never => {
  throw new PaymentJournalFormatError();
};
const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : fail());
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : fail());
const str = (v: unknown): string => (typeof v === 'string' && v.length > 0 ? v : fail());
const num = (v: unknown): number => (Number.isSafeInteger(v) && typeof v === 'number' ? v : fail());
const big = (v: unknown, bits: number): bigint => decimalBelow(v, 1n << BigInt(bits)) ?? fail();
const hex = (v: unknown, length: number): Uint8Array => lowerHex(v, length) ?? fail();
const word = (v: unknown): Uint8Array => hex(v, 32);
const coin = (v: unknown): CoinDescription => {
  const c = record(v);
  return { nonce: word(c.nonce), color: word(c.color), value: big(c.value, 128) };
};
const attempt = (a: Record<string, unknown>): PaymentAttempt => ({
  id: str(a.id),
  deadline: num(a.deadline),
});
const deposit = (a: Record<string, unknown>): DepositAttempt => ({
  ...attempt(a),
  to: a.to === 'payee' || a.to === 'payer' ? a.to : fail(),
});
const relayOf = (v: unknown): PaymentRelay => {
  const r = record(v);
  const account = str(r.account);
  return { account: /^[0-9a-f]{64}$/.test(account) ? account : fail(), wallet: str(r.wallet) };
};
