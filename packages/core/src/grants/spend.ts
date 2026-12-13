import {
  buildAccCall,
  checkAccCircuits,
  NO_HELD_COIN,
  requireDeployed,
  type AccCallInput,
} from '../acc-call.js';
import { unshieldedBalances } from '../coins/holdings.js';
import type { PaymentAttempt } from '../coins/journal.js';
import { paymentOutcome } from '../coins/pay.js';
import { parsePaymentAddress } from '../address.js';
import { AccountMissingError, type BuiltSignedCall } from '../coins/signed-call.js';
import { toHex } from '../hex.js';
import { readAccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import {
  bigEndian,
  grantChallenge,
  type GrantChallengeContext,
  type DeviceOperationArgs,
} from '../keys/challenge.js';
import { PassportError } from '../passport-error.js';
import { randomBytes } from '../platform-parts.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import type { Authorization, KeyProvider } from '../seams/key-provider.js';
import type { Prover } from '../seams/prover.js';
import type { TransactionStatus } from '../seams/transaction.js';
import type { Sender } from '../send.js';
import {
  checkGrantSpend,
  grantActiveAt,
  grantFromLedger,
  type GrantOpening,
  type GrantRead,
  type GrantRefusal,
  type GrantSpend,
} from './read.js';

/** What a grantee keeps from the ceremony. Plain data, so the dApp can store it between sessions. */
export interface HeldGrant {
  readonly address: ContractAddress;
  readonly grantId: Uint8Array;
  readonly originHash: Uint8Array;
  readonly slot: number;
  readonly opening: GrantOpening;
  /** The total after this withdrawal. Older saves can have several totals and no transaction IDs. */
  readonly pending?: readonly bigint[];
  readonly withdrawal?:
    | {
        readonly id: string;
        readonly attempts: readonly PaymentAttempt[];
      }
    | undefined;
}

// A payment can change the opening and clear pending fields. Keep the caller's other data.
type UpdatedGrant<G extends HeldGrant> = HeldGrant & Omit<G, keyof HeldGrant>;

export interface GrantReconciliation<G extends HeldGrant = HeldGrant> {
  readonly outcome: 'pending' | 'sent' | 'expired' | 'not-spent';
  /** Replace the stored grant with this one before the next withdrawal. */
  readonly grant: UpdatedGrant<G>;
}

/** Checks the saved transaction IDs without submitting anything. An indexer failure rejects. */
export async function reconcileGrantWithdrawal<G extends HeldGrant>(
  indexer: Pick<Indexer, 'transaction' | 'latestBlockTime'>,
  grant: G,
  options: CallOptions = {},
): Promise<GrantReconciliation<G>> {
  const { withdrawal, pending } = grant;
  const spent = pending?.[0];
  if (
    !withdrawal ||
    withdrawal.attempts.length === 0 ||
    pending?.length !== 1 ||
    spent === undefined
  ) {
    throw new RangeError('Expected a saved withdrawal with a transaction ID and spent total.');
  }
  const result = await paymentOutcome(indexer, withdrawal.attempts, options);
  if (result === undefined) return { outcome: 'pending', grant };
  const cleared = { ...grant, pending: [], withdrawal: undefined };
  if (result === 'none') return { outcome: 'expired', grant: cleared };
  if (result.result !== 'succeeded') return { outcome: 'not-spent', grant: cleared };
  return { outcome: 'sent', grant: { ...cleared, opening: { ...grant.opening, spent } } };
}

export interface UnshieldedGrantSpend {
  readonly color: Uint8Array;
  readonly amount: bigint;
  /** The recipient's unshielded wallet address on this network. */
  readonly recipient: string;
}

/**
 * `unknown`: the account has no record under the grant id. `balance`: the account holds less of
 * the color than an unshielded spend takes.
 */
export type GrantSpendRefusal =
  | GrantRefusal
  | 'pending'
  | 'legacy-pending'
  | 'unknown'
  | 'revoked'
  | 'stale'
  | 'expired'
  | 'balance';

/** Nothing was signed or proved. */
export class GrantSpendRefusedError extends PassportError {
  readonly _tag = 'GrantSpendRefusedError';
  readonly code = 'GRANT_SPEND_REFUSED';
  readonly reason: GrantSpendRefusal;

  constructor(reason: GrantSpendRefusal) {
    const message =
      reason === 'opening' || reason === 'legacy-pending'
        ? 'The saved grant is out of date. Check payment history, revoke the grant and request a new one.'
        : reason === 'pending'
          ? 'Reconcile the saved withdrawal before spending again.'
          : `The account would refuse this grant spend (${reason}).`;
    super(message);
    this.name = 'GrantSpendRefusedError';
    this.reason = reason;
  }
}

export interface HeldGrantCheckInput {
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs' | 'latestBlockTime'>;
  readonly options?: CallOptions;
}

/** Checking a wallet address also requires the network it must belong to. */
export interface HeldGrantPaymentCheckInput extends HeldGrantCheckInput {
  readonly networkId: string;
}

export type HeldGrantCheck =
  | { readonly ok: true; readonly read: GrantRead }
  | { readonly ok: false; readonly reason: GrantSpendRefusal };

/**
 * Reads the grant now and answers whether the account would accept `spend` under it. A read
 * error throws, so it never answers go. So does `CircuitNotDeployedError`, for an account that
 * cannot run the spend.
 */
export function checkHeldGrant(
  input: HeldGrantPaymentCheckInput,
  grant: HeldGrant,
  spend: UnshieldedGrantSpend,
): Promise<HeldGrantCheck>;
export function checkHeldGrant(
  input: HeldGrantCheckInput,
  grant: HeldGrant,
  spend: GrantSpend,
): Promise<HeldGrantCheck>;
export async function checkHeldGrant(
  input: HeldGrantCheckInput & { readonly networkId?: string },
  grant: HeldGrant,
  spend: GrantSpend | UnshieldedGrantSpend,
): Promise<HeldGrantCheck> {
  if (!isPayment(spend)) return checkAt(input, grant, spend);
  if (input.networkId === undefined) throw new TypeError('A payment needs a network ID.');
  return checkAt(input, grant, withdrawal(spend, input.networkId));
}

function isPayment(spend: GrantSpend | UnshieldedGrantSpend): spend is UnshieldedGrantSpend {
  return typeof spend.recipient === 'string';
}

function withdrawal(spend: UnshieldedGrantSpend, networkId: string) {
  const { address: recipient } = parsePaymentAddress(spend.recipient, networkId, 'unshielded');
  return {
    operation: 'withdraw_unshielded',
    color: spend.color,
    amount: spend.amount,
    recipient,
  } as const;
}

async function checkAt(
  input: HeldGrantCheckInput,
  grant: HeldGrant,
  spend: GrantSpend,
  pinnedState?: Uint8Array,
): Promise<HeldGrantCheck> {
  if (grant.withdrawal) return { ok: false, reason: 'pending' };
  if (grant.pending?.length) return { ok: false, reason: 'legacy-pending' };
  const { options } = input;
  const bytes =
    pinnedState ?? (await input.indexer.callInputs(grant.address, options))?.state.bytes;
  if (bytes === undefined) throw new AccountMissingError();
  const ledger = await readAccountLedger(bytes, input.ledger);
  const read = grantFromLedger(ledger, grant.grantId);
  if (read === undefined) return { ok: false, reason: 'unknown' };
  if (read.status !== 'live') return { ok: false, reason: read.status };
  // The builder already checked the verifier key. A standalone check has no artifact.
  if (pinnedState === undefined) {
    await requireDeployed(bytes, [`${spend.operation}_with_grant_jubjub`], 'jubjub');
  }
  if (read.record.scope.expires_at !== 0n) {
    const now = await input.indexer.latestBlockTime(options);
    // With no block time the expiry cannot be shown to hold, so stop.
    if (now === undefined || !grantActiveAt(read, BigInt(Math.floor(now / 1000)))) {
      return { ok: false, reason: 'expired' };
    }
  }
  const check = checkGrantSpend(read.record, grant.opening, spend);
  if (!check.ok) return check;
  if (spend.operation === 'withdraw_unshielded') {
    const held = unshieldedBalances(ledger).get(toHex(spend.color)) ?? 0n;
    if (held < spend.amount) return { ok: false, reason: 'balance' };
  }
  return { ok: true, read };
}

/**
 * For grant wallets that construct and grind their own challenge. Only the checked
 * withdrawal fields go to the signer. The grant opening stays with the caller.
 */
export interface GrantWithdrawalSigner {
  publicKey(options?: CallOptions): Promise<Uint8Array>;
  signWithdrawal(
    context: GrantChallengeContext & { readonly networkId: string },
    payment: DeviceOperationArgs['withdraw_unshielded'],
    options?: CallOptions,
  ): Promise<Extract<Authorization, { scheme: 'jubjub' }>>;
}

export interface GrantSpendInput extends Pick<
  AccCallInput,
  'artifact' | 'contract' | 'networkId' | 'ttlSeconds'
> {
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs' | 'latestBlockTime'>;
  readonly key: (KeyProvider & { readonly scheme: 'jubjub' }) | GrantWithdrawalSigner;
  readonly grant: HeldGrant;
  readonly options?: CallOptions;
}

export interface BuiltGrantSpend extends BuiltSignedCall {
  /** The spent total once this call is final. */
  readonly spent: bigint;
}

const CIRCUIT = 'withdraw_unshielded_with_grant_jubjub';
const point = (bytes: Uint8Array) => ({
  x: bigEndian(bytes.subarray(0, 32)),
  y: bigEndian(bytes.subarray(32)),
});

/**
 * Builds `withdraw_unshielded_with_grant_jubjub` from one state read. It refuses with
 * `GrantSpendRefusedError` every case that the record and the opening can show, before it signs.
 */
export async function buildGrantSpend(
  input: GrantSpendInput,
  spend: UnshieldedGrantSpend,
): Promise<BuiltGrantSpend> {
  const { grant, options } = input;
  const payment = withdrawal(spend, input.networkId);
  const { recipient, color, amount } = payment;
  const read = await input.indexer.callInputs(grant.address, options);
  if (read === undefined) throw new AccountMissingError();
  await checkAccCircuits(input.artifact, read.state.bytes, [CIRCUIT]);
  const check = await checkAt(input, grant, payment, read.state.bytes);
  if (!check.ok) throw new GrantSpendRefusedError(check.reason);
  const held = check.read;
  const { opening } = grant;

  const publicKey = await input.key.publicKey(options);
  const context = {
    address: grant.address,
    publicKey,
    grantId: grant.grantId,
    issuedAt: held.record.issued_at,
    nonce: held.record.nonce,
  };
  const auth =
    'signWithdrawal' in input.key
      ? await input.key.signWithdrawal({ ...context, networkId: input.networkId }, payment, options)
      : await input.key.sign(grantChallenge(payment.operation, payment, context), options);
  if (auth.scheme !== 'jubjub') throw new RangeError('The grant key did not sign as JubJub.');
  const [, , , , , recipientKind, pinned, maxCoinValue] = opening.scope;
  const zero = '00'.repeat(32);
  const built = await buildAccCall({
    artifact: input.artifact,
    contract: input.contract,
    witnesses: NO_HELD_COIN,
    state: read.state,
    ledgerParameters: read.ledgerParameters,
    zswapChainState: read.zswapChainState,
    circuit: CIRCUIT,
    args: [
      color,
      amount,
      { bytes: recipient },
      point(publicKey),
      grant.originHash,
      BigInt(grant.slot),
      opening.salt,
      recipientKind,
      pinned,
      maxCoinValue,
      opening.spent,
      point(auth.commitment),
      bigEndian(auth.response),
      auth.grindNonce,
    ],
    coinPublicKey: zero,
    encryptionPublicKey: zero,
    networkId: input.networkId,
    ttlSeconds: input.ttlSeconds,
  });
  return {
    transaction: { stage: 'unproven', bytes: built.bytes },
    circuit: CIRCUIT,
    result: built.result,
    authNonce: held.record.nonce,
    spent: opening.spent + amount,
  };
}

export interface GrantWithdrawInput<G extends HeldGrant = HeldGrant> extends Omit<
  GrantSpendInput,
  'options'
> {
  readonly grant: G;
  readonly prover: Pick<Prover, 'prove'>;
  /** Its fee payer pays the call. The account and the grant key pay nothing. */
  readonly sender: Pick<Sender, 'send'>;
  /** Bounds each wait on the chain. */
  readonly timeoutMs: number;
  /**
   * Atomically replace the saved grant before each submission. A failed write stops the send.
   * On restart, call `reconcileGrantWithdrawal` before attempting another spend.
   */
  readonly onSending: (grant: UpdatedGrant<G>) => Promise<void>;
}

export interface GrantWithdrawal<G extends HeldGrant = HeldGrant> {
  readonly id: string;
  readonly status: TransactionStatus;
  /** Store it in place of the old one: the next spend needs the new spent total. */
  readonly grant: UpdatedGrant<G>;
}

/**
 * Withdraws under a grant key, with no owner key and no prompt, and waits until `final`. A spend
 * that the account would refuse rejects with `GrantSpendRefusedError` before any proof. Run one
 * spend of a grant at a time, from the grant stored last; across tabs, hold one lock over that read,
 * the spend, and the store.
 */
export async function withdrawWithGrant<G extends HeldGrant>(
  input: GrantWithdrawInput<G>,
  spend: UnshieldedGrantSpend,
  options: CallOptions = {},
): Promise<GrantWithdrawal<G>> {
  const { grant } = input;
  const id = toHex(randomBytes(16));
  const attempts: PaymentAttempt[] = [];
  let spent = grant.opening.spent;
  const status = await input.sender.send(
    async (o) => {
      const built = await buildGrantSpend({ ...input, options: o }, spend);
      spent = built.spent;
      return input.prover.prove(built.transaction, [built.circuit], o);
    },
    {
      ...options,
      account: grant.address,
      until: 'final',
      timeoutMs: input.timeoutMs,
      onSubmitted: async (tx) => {
        // The sponsor's submission window can end before the proof's TTL.
        attempts.push({ id: tx, deadline: Date.now() + input.ttlSeconds * 1_000 });
        await input.onSending({
          ...grant,
          pending: [spent],
          withdrawal: { id, attempts: attempts.slice() },
        });
      },
    },
  );
  return {
    id,
    status,
    grant: { ...grant, opening: { ...grant.opening, spent }, pending: [], withdrawal: undefined },
  };
}
