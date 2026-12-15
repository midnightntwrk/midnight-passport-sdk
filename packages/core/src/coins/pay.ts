import { AddressError, parsePaymentAddress } from '../address.js';
import { toHex } from '../hex.js';
import { checkCoin, sealInboxEntry } from '../inbox/entry.js';
import type { AccountLedger } from '../inbox/ledger.js';
import { PassportError, tagOf } from '../passport-error.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer, UnshieldedOutput } from '../seams/indexer.js';
import type { LocalStore, Platform, PlatformLock } from '../seams/platform.js';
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
  type PaymentRelay,
  type PaymentStep,
} from './journal.js';
import { unshieldedBalances } from './holdings.js';
import type { BuiltDeposit } from './deposit.js';
import {
  DeviceKeysMissingError,
  RelayKeyLostError,
  attachWalletInput,
  dropRelayWallet,
  loadRelayWallet,
  newRelayWallet,
  saveRelayWallet,
  type RelayPlatform,
  type RelayWallet,
} from './relay.js';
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
  /** Needed only to pay an account. */
  readonly relay?: RelayInput;
}

export interface RelayInput {
  /** `buildDeposit` of an unshielded deposit into `to`, with the pinned build's inputs. */
  readonly deposit: (
    to: ContractAddress,
    deposit: { readonly color: Uint8Array; readonly amount: bigint },
    options: CallOptions,
  ) => Promise<BuiltDeposit>;
  readonly indexer: Pick<Indexer, 'unshieldedOutputs'>;
  /** Seals the wallet key of each payment. */
  readonly platform: Pick<Platform, 'deviceKeys' | 'randomBytes'>;
}

export interface PayRequest {
  /** `account`: the send pays a new wallet of this device, and that wallet deposits into `to`. */
  readonly kind: 'unshielded' | 'shielded' | 'account';
  readonly color: Uint8Array;
  readonly amount: bigint;
  /** A wallet address of the same kind, or an account's contract address. */
  readonly to: string;
  /** What the pending read shows as the recipient of an account payment, such as its name. */
  readonly name?: string;
  readonly signal?: CallOptions['signal'];
  /** Gets the events of this call and of the open send that it finishes first. */
  readonly onEvent?: (event: PaymentEvent) => void;
}

export interface PayResult {
  readonly payment: string;
  /** The spend, at `final`. */
  readonly status: TransactionStatus;
  /** `pending` when the change entry's append did not land: `reconcile` sends it again. */
  readonly changeEntry: 'none' | 'appended' | 'pending';
  /** Only for an account payment: whether the payee got the value or the payer got it back. */
  readonly outcome?: 'sent' | 'returned';
}

export class NotEnoughFundsError extends PassportError {
  readonly _tag = 'NotEnoughFundsError';
  readonly code = 'NOT_ENOUGH_FUNDS';

  constructor() {
    super('The unshielded balance of this color is too low for the payment.');
    this.name = 'NotEnoughFundsError';
  }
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
   * `RangeError` before anything else; `NotEnoughFundsError`, `NoCoinLargeEnoughError` or `PaymentNotSpentError`;
   * `PaymentPendingError` while an open send cannot finish yet; and `SendUncertainError` while a
   * payment can still land. An account payment also rejects with a deposit build error or
   * `DeviceKeysMissingError` before the prompt, and with `PaymentPendingError` after its send.
   */
  pay(request: PayRequest): Promise<PayResult>;
  /**
   * Settles the open send against the chain, as far as it can now. With `append`, it sends a
   * pending change entry, which prompts. It sends the deposit of an account payment, which does not
   * prompt. Resolves with the open entry's id, or `undefined`.
   */
  reconcile(options?: Settle): Promise<string | undefined>;
}

/** A success first, then `undefined` while any attempt can still land, then the failure or `none`. */
export async function paymentOutcome(
  indexer: Pick<Indexer, 'transaction' | 'latestBlockTime'>,
  attempts: readonly PaymentAttempt[],
  options: CallOptions,
): Promise<TransactionStatus | 'none' | undefined> {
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

/** Without `lock`, one `Payments` per scope: another writer of the journal can pay twice. */
export function createPayments(input: PaymentsInput): Payments {
  checkTimerMs('timeoutMs', input.timeoutMs);
  checkTimerMs('ttlMs', input.ttlMs);
  const { local, scope, store, sender, indexer } = input;
  const now = input.now ?? Date.now;
  let listener: ((event: PaymentEvent) => void) | undefined;
  const event = (e: PaymentEvent) => {
    input.onEvent?.(e);
    listener?.(e);
  };
  const emit = (payment: string, step: PaymentStep | 'finished') =>
    event({ kind: 'step', payment, step });
  // The journal already holds the change, so a failed save is replayed on the next load.
  const persist = () => saveCoinStore(local, scope, store).catch(() => undefined);
  const relayPlatform = (): RelayPlatform => {
    const { platform } = input.relay ?? noRelay();
    if (platform.deviceKeys === undefined) throw new DeviceKeysMissingError();
    return { randomBytes: platform.randomBytes, deviceKeys: platform.deviceKeys };
  };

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
        if (builds++ > 0) event({ kind: 'approval-needed', payment });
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
      const intent = journal.entries().find((e) => e.id === id)?.intent;
      await journal.finish(id, outcome);
      if (intent?.kind === 'unshielded' && intent.relay) {
        await dropRelayWallet(local, scope.network, intent.relay.wallet).catch(() => undefined);
      }
      emit(id, 'finished');
    };

    function deposit(
      entry: JournalEntry,
      to: 'payee' | 'payer',
      account: ContractAddress,
      wallet: RelayWallet,
      coin: UnshieldedOutput,
      options: CallOptions,
    ): Promise<TransactionStatus> {
      const relay = input.relay ?? noRelay();
      return sender.send(
        async (o) => {
          const built = await relay.deposit(
            account,
            { color: entry.intent.color, amount: coin.value },
            o,
          );
          const proven = await input.prover.prove(built.transaction, ['deposit_unshielded'], o);
          return attachWalletInput(proven, wallet, coin);
        },
        {
          account: scope.address,
          until: 'final',
          timeoutMs: input.timeoutMs,
          ...options,
          onSubmitted: async (id) => {
            await journal.depositAttempt(entry.id, { id, deadline: now() + input.ttlMs, to });
            emit(entry.id, to === 'payee' ? 'deposit-sent' : 'return-sent');
          },
        },
      );
    }

    /** The second leg of an account payment, after its send landed. */
    async function relayed(entry: JournalEntry, relay: PaymentRelay, options: Settle) {
      const found = await paymentOutcome(indexer, entry.deposits, options);
      if (found === undefined) return entry.id;
      if (found !== 'none' && found.result === 'succeeded') {
        const back = entry.deposits.find((d) => d.id === found.id)?.to === 'payer';
        await finish(entry.id, back ? 'returned' : 'sent');
        return undefined;
      }
      const wallet = await loadRelayWallet(local, relayPlatform(), scope.network, relay.wallet);
      if (wallet === undefined) throw new RelayKeyLostError(entry.id);
      const outputs = entry.landed
        ? await (input.relay ?? noRelay()).indexer.unshieldedOutputs(entry.landed.id, options)
        : undefined;
      const coin = outputs?.find((o) => o.owner === relay.wallet);
      if (coin === undefined) return entry.id;
      // A deposit that failed on chain, or a return that started, sends the value back.
      let to: 'payee' | 'payer' =
        found !== 'none' || entry.deposits.some((d) => d.to === 'payer') ? 'payer' : 'payee';
      try {
        await deposit(
          entry,
          to,
          to === 'payee' ? relay.account : scope.address,
          wallet,
          coin,
          options,
        );
      } catch (error) {
        if (to === 'payer' || !refusedByChain(error)) throw error;
        to = 'payer';
        await deposit(entry, to, scope.address, wallet, coin, options);
      }
      await finish(entry.id, to === 'payer' ? 'returned' : 'sent');
      return undefined;
    }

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
    async function settle(options: Settle, id?: string): Promise<string | undefined> {
      const entry =
        id === undefined
          ? journal.open()
          : journal.entries().find((e) => e.id === id && e.outcome === undefined);
      if (entry === undefined) return undefined;
      if (entry.landed === undefined) {
        // The attempt is saved before its submit, so with none, nothing went out.
        const found = await paymentOutcome(indexer, entry.attempts, options);
        if (found === undefined) return entry.id;
        if (found === 'none' || found.result !== 'succeeded') {
          const absent = entry.attempts.length === 0 ? 'refused' : 'expired';
          await finish(entry.id, found === 'none' ? absent : 'not-spent');
          return undefined;
        }
        return (await land(entry, found, options)) ? settle(options, entry.id) : entry.id;
      }
      if (entry.intent.kind === 'unshielded' && entry.intent.relay) {
        return relayed(entry, entry.intent.relay, options);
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
        return settle(options, entry.id);
      }
      // An append that can still land must not be sent twice.
      const found = await paymentOutcome(indexer, entry.appends, options);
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
      return serial(async () => {
        const { journal, settle } = await session();
        const open = await settle(options);
        // A relay whose second leg cannot finish stays open, and the next send passes it.
        let parked: string | undefined;
        for (const { id, outcome } of journal.entries()) {
          if (outcome === undefined && id !== open) {
            const left = await settle(options, id);
            parked ??= left;
          }
        }
        return open ?? parked;
      });
    },

    async pay(request) {
      if (paying) throw new PaymentPendingError(paying.id ?? '');
      const running = { id: undefined as string | undefined };
      paying = running;
      listener = request.onEvent;
      try {
        return await serial(() => pay(request, running));
      } finally {
        listener = undefined;
        paying = undefined;
      }
    },
  };

  async function pay(request: PayRequest, running: { id: string | undefined }): Promise<PayResult> {
    const options: CallOptions = request.signal ? { signal: request.signal } : {};
    const { color, amount, to } = request;
    const account = request.kind === 'account';
    // Before the open send's append, which prompts and pays.
    if (account) {
      relayPlatform();
      if (!/^[0-9a-f]{64}$/.test(to)) throw new AddressError('malformed');
      if (to === scope.address) throw new RangeError('An account cannot pay itself.');
    }
    if (amount === 0n) throw new RangeError('A payment must be worth at least 1.');
    const recipient = account ? undefined : parsePaymentAddress(to, scope.network, request.kind);
    checkCoin({ nonce: new Uint8Array(32), color, value: amount });
    const { journal, finish, land, settle } = await session();
    const entryFor = (id: string) => journal.entries().find((entry) => entry.id === id);
    const pendingError = (id: string, cause?: unknown) =>
      new PaymentPendingError(entryFor(id) ?? id, cause);
    const pending = await settle({ ...options, append: true });
    if (pending !== undefined) throw pendingError(pending);
    if (recipient?.kind !== 'shielded') {
      const balances = unshieldedBalances(await input.account(options));
      if ((balances.get(toHex(color)) ?? 0n) < amount) throw new NotEnoughFundsError();
    }
    let call: OwnerCall;
    let wallet: RelayWallet | undefined;
    let intent: PaymentIntent = { kind: 'unshielded', color, amount, recipient: to };
    if (recipient === undefined) {
      const relay = input.relay ?? noRelay();
      // The payee's deposit and the return must both build before the prompt.
      await relay.deposit(to, { color, amount }, options);
      await relay.deposit(scope.address, { color, amount }, options);
      wallet = await newRelayWallet(relayPlatform(), scope.network);
      const address = parsePaymentAddress(wallet.address, scope.network, 'unshielded');
      call = { circuit: 'withdraw_unshielded', color, amount, recipient: address };
      intent = {
        ...intent,
        recipient: request.name ?? to,
        relay: { account: to, wallet: wallet.address },
      };
    } else if (recipient.kind === 'unshielded') {
      call = { circuit: 'withdraw_unshielded', color, amount, recipient };
    } else {
      const coin = store.select(color, amount);
      if (coin === undefined) throw new NoCoinLargeEnoughError();
      call = { circuit: 'withdraw_shielded', color, amount, recipient, coin, store };
      intent = { kind: 'shielded', color, amount, recipient: to, input: coin };
    }
    const { id } = await journal.begin(intent);
    const landSend = async (sent: TransactionStatus) => {
      for (let tries = 0; ; tries++) {
        const entry = entryFor(id);
        if (entry?.landed !== undefined || (entry && (await land(entry, sent, options)))) return;
        if (tries * 1_000 >= input.timeoutMs) throw pendingError(id);
        await sleep(1_000, request.signal);
      }
    };
    running.id = id;
    emit(id, 'intent');
    let status: TransactionStatus;
    try {
      if (wallet) await saveRelayWallet(local, relayPlatform(), scope.network, wallet);
      status = await send(id, call, options, async (tx, deadline, built) => {
        await journal.attempt(id, { id: tx, deadline, change: built?.change });
        emit(id, 'sent');
      });
    } catch (error) {
      if (error instanceof SendUncertainError) throw error;
      // Any other end of a send means that none of its payments can land.
      const failed = error instanceof CallFailedError ? error.status : undefined;
      const outcome = tagOf(error) === 'PaymentExpiredError' ? 'expired' : 'refused';
      await finish(id, failed ? 'not-spent' : outcome).catch(() => undefined);
      throw failed ? new PaymentNotSpentError(failed) : error;
    }
    if (account) {
      // The send went out, so the payment can only end through `reconcile` now.
      try {
        await landSend(status);
        if ((await settle(options, id)) !== undefined) {
          throw pendingError(id);
        }
      } catch (cause) {
        throw cause instanceof PaymentPendingError ? cause : pendingError(id, cause);
      }
      const outcome = entryFor(id)?.outcome;
      return {
        payment: id,
        status,
        changeEntry: 'none',
        outcome: outcome === 'returned' ? 'returned' : 'sent',
      };
    }
    await landSend(status);
    const landed = entryFor(id);
    const change = landed && landedChange(landed);
    // The spend landed, so an error here leaves only the change entry for `reconcile`.
    const left = await settle({ ...options, append: true }, id).catch(() => id);
    const changeEntry = change === undefined ? 'none' : left === undefined ? 'appended' : 'pending';
    return { payment: id, status, changeEntry };
  }
}

type Settle = CallOptions & { readonly append?: boolean };

const noRelay = (): never => {
  throw new TypeError('A payment to an account needs the `relay` input.');
};

// The target refused the deposit for good, so the value can only go back.
const CHAIN_REFUSALS = new Set([
  'CallFailedError',
  'CircuitNotDeployedError',
  'VerifierKeyMismatchError',
  'AccountStateError',
]);
const refusedByChain = (error: unknown): boolean => CHAIN_REFUSALS.has(String(tagOf(error)));
