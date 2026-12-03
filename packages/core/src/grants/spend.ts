import { buildAccCall, checkAccCircuits, NO_HELD_COIN, type AccCallInput } from '../acc-call.js';
import { parsePaymentAddress } from '../address.js';
import { AccountMissingError, type BuiltSignedCall } from '../coins/signed-call.js';
import { readAccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import { bigEndian, grantChallenge } from '../keys/challenge.js';
import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import type { KeyProvider } from '../seams/key-provider.js';
import {
  checkGrantSpend,
  grantActiveAt,
  grantFromLedger,
  type GrantOpening,
  type GrantRefusal,
} from './read.js';

/** What a grantee keeps from the ceremony. Plain data, so the dApp can store it between sessions. */
export interface HeldGrant {
  readonly address: ContractAddress;
  readonly grantId: Uint8Array;
  readonly originHash: Uint8Array;
  readonly slot: number;
  /** `spent` must equal the account's spent total, or every spend is refused as `opening`. */
  readonly opening: GrantOpening;
}

export interface UnshieldedGrantSpend {
  readonly color: Uint8Array;
  readonly amount: bigint;
  /** The recipient's unshielded wallet address on this network. */
  readonly recipient: string;
}

/** `unknown`: the account has no record under the grant id. */
export type GrantSpendRefusal = GrantRefusal | 'unknown' | 'revoked' | 'stale' | 'expired';

/** Nothing was signed or proved. */
export class GrantSpendRefusedError extends PassportError {
  readonly _tag = 'GrantSpendRefusedError';
  readonly code = 'GRANT_SPEND_REFUSED';
  readonly reason: GrantSpendRefusal;

  constructor(reason: GrantSpendRefusal) {
    super(`The account would refuse this grant spend (${reason}).`);
    this.name = 'GrantSpendRefusedError';
    this.reason = reason;
  }
}

export interface GrantSpendInput extends Pick<
  AccCallInput,
  'artifact' | 'contract' | 'networkId' | 'ttlSeconds'
> {
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs' | 'latestBlockTime'>;
  readonly key: KeyProvider & { readonly scheme: 'jubjub' };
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
  const { address: recipient } = parsePaymentAddress(
    spend.recipient,
    input.networkId,
    'unshielded',
  );
  const read = await input.indexer.callInputs(grant.address, options);
  if (read === undefined) throw new AccountMissingError();
  await checkAccCircuits(input.artifact, read.state.bytes, [CIRCUIT]);
  const held = grantFromLedger(
    await readAccountLedger(read.state.bytes, input.ledger),
    grant.grantId,
  );
  if (held === undefined) throw new GrantSpendRefusedError('unknown');
  if (held.status !== 'live') throw new GrantSpendRefusedError(held.status);
  const now = await input.indexer.latestBlockTime(options);
  if (now !== undefined && !grantActiveAt(held, BigInt(Math.floor(now / 1000)))) {
    throw new GrantSpendRefusedError('expired');
  }
  const { opening } = grant;
  const check = checkGrantSpend(held.record, opening, {
    operation: 'withdraw_unshielded',
    ...spend,
    recipient,
  });
  if (!check.ok) throw new GrantSpendRefusedError(check.reason);

  const publicKey = await input.key.publicKey(options);
  const challenge = grantChallenge(
    'withdraw_unshielded',
    { color: spend.color, amount: spend.amount, recipient },
    {
      address: grant.address,
      publicKey,
      grantId: grant.grantId,
      issuedAt: held.record.issued_at,
      nonce: held.record.nonce,
    },
  );
  const auth = await input.key.sign(challenge, options);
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
      spend.color,
      spend.amount,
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
    spent: opening.spent + spend.amount,
  };
}
