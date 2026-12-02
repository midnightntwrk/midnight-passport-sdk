import { parsePaymentAddress } from '../address.js';
import { toHex } from '../hex.js';
import { checkCoin, sealInboxEntry } from '../inbox/entry.js';
import type { AccountLedger } from '../inbox/ledger.js';
import { PassportError } from '../passport-error.js';
import type { CallOptions } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import type { LocalStore, PlatformLock } from '../seams/platform.js';
import type { Prover } from '../seams/prover.js';
import type { TransactionStatus } from '../seams/transaction.js';
import { sleep } from '../timer.js';
import { checkTimerMs } from '../timer-ms.js';
import { CallFailedError, SendUncertainError, type Sender } from '../send.js';
import {
  PaymentPendingError,
  landedChange,
  loadPaymentJournal,
  replayJournal,
  type JournalEntry,
  type PaymentAttempt,
  type PaymentIntent,
  type PaymentOutcome,
  type PaymentStep,
} from './journal.js';
import { contractCommitment, outputPositions } from './positions.js';
import { saveCoinStore, type CoinStore, type CoinStoreScope } from './store.js';
import type { BuiltOwnerCall, OwnerCall } from './withdraw.js';

export type PaymentEvent =
  /** A rebuild signs again, so the passkey prompts again. */
  | { readonly kind: 'approval-needed'; readonly payment: string }
  | { readonly kind: 'step'; readonly payment: string; readonly step: PaymentStep | 'finished' };

export interface PaymentsInput {
  readonly local: LocalStore;
  /** The account's address is `scope.address`. */
  readonly scope: CoinStoreScope;
  /** The live store, from `loadCoinStore`. Each send writes this object, then saves it. */
  readonly store: CoinStore;
  /** `buildOwnerCall` with the account's inputs and signer. */
  readonly build: (call: OwnerCall, options: CallOptions) => Promise<BuiltOwnerCall>;
  /** The account's ledger at the indexer's latest block: `callInputs`, then `readAccountLedger`. */
  readonly account: (options: CallOptions) => Promise<AccountLedger>;
  readonly prover: Prover;
  readonly sender: Sender;
  readonly indexer: Pick<Indexer, 'transaction' | 'zswapEvents' | 'latestBlockTime'>;
  /** Bounds each wait on the chain. */
  readonly timeoutMs: number;
  /** The TTL of each call: at least the `ttlSeconds * 1000` that each build uses. */
  readonly ttlMs: number;
  /** Holds the scope's journal for one payment at a time across tabs. */
  readonly lock?: PlatformLock;
  readonly now?: () => number;
  readonly onEvent?: (event: PaymentEvent) => void;
}

export interface PayRequest {
  readonly kind: 'unshielded' | 'shielded';
  readonly color: Uint8Array;
  readonly amount: bigint;
  /** A wallet address of the same kind. */
  readonly to: string;
  readonly signal?: CallOptions['signal'];
}

export interface PayResult {
  readonly payment: string;
  /** The spend, at `final`. */
  readonly status: TransactionStatus;
  /** `pending` when the change entry's append did not land: `reconcile` sends it again. */
  readonly changeEntry: 'none' | 'appended' | 'pending';
}

/** The contract spends one coin per call. Nothing was sent. */
export class NoCoinLargeEnoughError extends PassportError {
  readonly _tag = 'NoCoinLargeEnoughError';
  readonly code = 'NO_COIN_LARGE_ENOUGH';

  constructor() {
    super('No single held coin of this color covers the amount.');
    this.name = 'NoCoinLargeEnoughError';
  }
}

/** The transaction is final but its call failed. The store did not change. */
export class PaymentNotSpentError extends PassportError {
  readonly _tag = 'PaymentNotSpentError';
  readonly code = 'PAYMENT_NOT_SPENT';
  readonly feeCharged: boolean;

  constructor(status: TransactionStatus) {
    super('The send did not spend: its call failed on chain.');
    this.name = 'PaymentNotSpentError';
    this.feeCharged = status.result === 'partly-failed';
  }
}

export interface Payments {
  /**
   * Checks the address and the amount, finishes an open send, then sends. Throws `AddressError` or
   * `RangeError` before anything else; `NoCoinLargeEnoughError` or `PaymentNotSpentError`;
   * `PaymentPendingError` while an open send cannot finish yet; and `SendUncertainError` while a
   * payment can still land.
   */
  pay(request: PayRequest): Promise<PayResult>;
  /**
   * Settles the open send against the chain, as far as it can now. With `append`, it sends a
   * pending change entry, which prompts. Resolves with the open entry's id, or `undefined`.
   */
  reconcile(options?: Settle): Promise<string | undefined>;
}

/** Without `lock`, one `Payments` per scope: another writer of the journal can pay twice. */
export function createPayments(input: PaymentsInput): Payments {
  checkTimerMs('timeoutMs', input.timeoutMs);
  checkTimerMs('ttlMs', input.ttlMs);
  const { local, scope, store, sender, indexer } = input;
  const now = input.now ?? Date.now;
  const emit = (payment: string, step: PaymentStep | 'finished') =>
    input.onEvent?.({ kind: 'step', payment, step });
  // The journal already holds the change, so a failed save is replayed on the next load.
  const persist = () => saveCoinStore(local, scope, store).catch(() => undefined);

  /** A success first, then `undefined` while any attempt can still land, then the failure or `none`. */
  async function outcome(attempts: readonly PaymentAttempt[], options: CallOptions) {
    let failed: TransactionStatus | undefined;
    let open = false;
    let indexed: number | undefined;
    for (const attempt of attempts) {
      const status = await indexer.transaction(attempt.id, options);
      if (status?.level === 'final' && status.result === 'succeeded') return status;
      if (status?.level === 'final') failed = status;
      else if (status !== undefined) open = true;
      else {
        indexed ??= (await indexer.latestBlockTime(options)) ?? 0;
        // A row that lands between the two reads must keep the attempt open.
        if (indexed <= attempt.deadline || (await indexer.transaction(attempt.id, options))) {
          open = true;
        }
      }
    }
    return open ? undefined : (failed ?? 'none');
  }

  function send(
    payment: string,
    call: OwnerCall,
    options: CallOptions,
    record: (id: string, deadline: number, built: BuiltOwnerCall | undefined) => Promise<void>,
  ): Promise<TransactionStatus> {
    let built: BuiltOwnerCall | undefined;
    let builds = 0;
    return sender.send(
      async (o) => {
        if (builds++ > 0) input.onEvent?.({ kind: 'approval-needed', payment });
        built = await input.build(call, o);
        return input.prover.prove(built.transaction, [built.circuit], o);
      },
      {
        account: scope.address,
        until: 'final',
        timeoutMs: input.timeoutMs,
        ...options,
        // The build set the ttl before this, by the same clock.
        onSubmitted: (id) => record(id, now() + input.ttlMs, built),
      },
    );
  }

  async function session() {
    const journal = await loadPaymentJournal(local, scope, now);
    const saved = toHex(store.serialize());
    replayJournal(journal, store);
    if (toHex(store.serialize()) !== saved) await persist();

    const finish = async (id: string, outcome: PaymentOutcome) => {
      await journal.finish(id, outcome);
      emit(id, 'finished');
    };

    /** `false` while the indexer lacks the change's block. */
    async function land(entry: JournalEntry, status: TransactionStatus, options: CallOptions) {
      const change = entry.attempts.find((a) => a.id === status.id)?.change;
      let mtIndex: bigint | undefined;
      if (change !== undefined) {
        const positions = await outputPositions(indexer, status.block, options);
        mtIndex = positions?.get(await contractCommitment(change, scope.address));
        if (mtIndex === undefined) return false;
      }
      await journal.landed(entry.id, status.id, mtIndex);
      replayJournal(journal, store);
      await persist();
      return true;
    }

    async function inInbox(bytes: Uint8Array, options: CallOptions): Promise<boolean> {
      const { inbox, inbox_count } = await input.account(options);
      for (let i = 0n; i < inbox_count; i++) {
        if (inbox.member(i) && toHex(inbox.lookup(i)) === toHex(bytes)) return true;
      }
      return false;
    }

    /** Moves the open send on as far as the chain allows. Resolves with its id while it stays open. */
    async function settle(options: Settle): Promise<string | undefined> {
      const entry = journal.open();
      if (entry === undefined) return undefined;
      if (entry.landed === undefined) {
        // The attempt is saved before its submit, so with none, nothing went out.
        const found = entry.attempts.length === 0 ? 'none' : await outcome(entry.attempts, options);
        if (found === undefined) return entry.id;
        if (found === 'none' || found.result !== 'succeeded') {
          await finish(entry.id, found === 'none' ? 'refused' : 'not-spent');
          return undefined;
        }
        return (await land(entry, found, options)) ? settle(options) : entry.id;
      }
      const change = landedChange(entry);
      if (change === undefined || (entry.entry && (await inInbox(entry.entry, options)))) {
        await finish(entry.id, 'sent');
        return undefined;
      }
      if (entry.entry === undefined) {
        const { enc_key } = await input.account(options);
        await journal.sealed(entry.id, await sealInboxEntry(enc_key, change));
        emit(entry.id, 'change-sealed');
        return settle(options);
      }
      // An append that can still land must not be sent twice.
      const found = entry.appends.length > 0 ? await outcome(entry.appends, options) : 'none';
      if (found === undefined || (found !== 'none' && found.result === 'succeeded'))
        return entry.id;
      if (options.append !== true) return entry.id;
      const call = { circuit: 'append_inbox', entry: entry.entry } as const;
      await send(entry.id, call, options, async (id, deadline) => {
        await journal.appendAttempt(entry.id, { id, deadline });
        emit(entry.id, 'append-sent');
      });
      await finish(entry.id, 'sent');
      return undefined;
    }

    return { journal, finish, land, settle };
  }

  let queue: Promise<unknown> = Promise.resolve();
  const serial = <A>(run: () => Promise<A>): Promise<A> => {
    const held = () =>
      input.lock ? input.lock(`mn-passport:pay:${scope.network}:${scope.address}`, run) : run();
    const next = queue.then(held, held);
    queue = next.catch(() => undefined);
    return next;
  };
  let paying: { id: string | undefined } | undefined;

  return {
    async reconcile(options = {}) {
      return serial(async () => (await session()).settle(options));
    },

    async pay(request) {
      const options: CallOptions = request.signal ? { signal: request.signal } : {};
      const { color, amount, to } = request;
      // Before the open send's append, which prompts and pays.
      const recipient = parsePaymentAddress(to, scope.network, request.kind);
      checkCoin({ nonce: new Uint8Array(32), color, value: amount });
      if (paying) throw new PaymentPendingError(paying.id ?? '');
      const running = { id: undefined as string | undefined };
      paying = running;
      try {
        return await serial(() => payOnce(request, recipient, options, running));
      } finally {
        paying = undefined;
      }
    },
  };

  async function payOnce(
    request: PayRequest,
    recipient: ReturnType<typeof parsePaymentAddress>,
    options: CallOptions,
    running: { id: string | undefined },
  ): Promise<PayResult> {
    const { color, amount, to } = request;
    const { journal, finish, land, settle } = await session();
    const pending = await settle({ ...options, append: true });
    if (pending !== undefined) throw new PaymentPendingError(pending);
    let call: OwnerCall;
    let intent: PaymentIntent = { kind: 'unshielded', color, amount, recipient: to };
    if (recipient.kind === 'unshielded') {
      call = { circuit: 'withdraw_unshielded', color, amount, recipient };
    } else {
      const coin = store.select(color, amount);
      if (coin === undefined) throw new NoCoinLargeEnoughError();
      call = { circuit: 'withdraw_shielded', color, amount, recipient, coin, store };
      intent = { kind: 'shielded', color, amount, recipient: to, input: coin };
    }
    const { id } = await journal.begin(intent);
    running.id = id;
    emit(id, 'intent');
    let status: TransactionStatus;
    try {
      status = await send(id, call, options, async (tx, deadline, built) => {
        await journal.attempt(id, { id: tx, deadline, change: built?.change });
        emit(id, 'sent');
      });
    } catch (error) {
      if (error instanceof SendUncertainError) throw error;
      // Any other end of a send means that none of its payments can land.
      const failed = error instanceof CallFailedError ? error.status : undefined;
      await finish(id, failed ? 'not-spent' : 'refused').catch(() => undefined);
      throw failed ? new PaymentNotSpentError(failed) : error;
    }
    for (let tries = 0; ; tries++) {
      const entry = journal.open();
      if (entry !== undefined && (await land(entry, status, options))) break;
      if (tries * 1_000 >= input.timeoutMs) throw new PaymentPendingError(id);
      await sleep(1_000, request.signal);
    }
    const landed = journal.open();
    const change = landed && landedChange(landed);
    // The spend landed, so an error here leaves only the change entry for `reconcile`.
    const left = await settle({ ...options, append: true }).catch(() => id);
    const changeEntry = change === undefined ? 'none' : left === undefined ? 'appended' : 'pending';
    return { payment: id, status, changeEntry };
  }
}

type Settle = CallOptions & { readonly append?: boolean };
