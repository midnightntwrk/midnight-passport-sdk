import { NO_HELD_COIN, buildAccCall, checkAccCircuits, type AccCallInput } from '../acc-call.js';
import type { ShieldedAddress, UnshieldedAddress } from '../address.js';
import { toHex } from '../hex.js';
import type { CoinDescription } from '../inbox/entry.js';
import {
  readAccountLedger,
  readDeviceLedger,
  type AccountLedgerOf,
  type DeviceLedger,
} from '../inbox/ledger.js';
import { deviceChallenge } from '../keys/challenge.js';
import { assertFresh } from '../keys/nonce.js';
import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import type { UnprovenTransaction } from '../seams/transaction.js';
import type { CoinStore, HeldCoin } from './store.js';
import { heldCoinWitness } from './witness.js';

/** The account state at the block that a call is built on. */
export interface SignedState extends Pick<DeviceLedger, 'devices'> {
  readonly address: ContractAddress;
  /** The challenge signs over it. */
  readonly authNonce: bigint;
  readonly deviceEpoch: bigint;
}

/** An owner key on the p256 arm. `owner` gives the passkey one. */
export interface OwnerSigner {
  readonly arm: 'p256';
  /** 64 bytes, `x` then `y`, big-endian. */
  readonly publicKey: Uint8Array;
  /**
   * Can prompt once. Gives the circuit's `auth` argument for the 32-byte `challenge`. The key's
   * use counter is the one of its live entry in `state.devices`, which differs from `auth_nonce`
   * after another device signs or a recovery.
   */
  authorize(challenge: Uint8Array, state: SignedState, options?: CallOptions): Promise<unknown>;
}

export type OwnerCall =
  | {
      readonly circuit: 'withdraw_unshielded';
      readonly color: Uint8Array;
      readonly amount: bigint;
      readonly recipient: UnshieldedAddress;
    }
  | {
      readonly circuit: 'withdraw_shielded';
      readonly color: Uint8Array;
      readonly amount: bigint;
      readonly recipient: ShieldedAddress;
      /** The witness gives this coin only while `store` holds it. */
      readonly coin: HeldCoin;
      readonly store: CoinStore;
    }
  | { readonly circuit: 'append_inbox'; readonly entry: Uint8Array }
  | {
      readonly circuit: 'issue_grant';
      readonly grantId: Uint8Array;
      /** `derive_grant_scope_digest` of `salt` and `scope`. The circuit recomputes it. */
      readonly scopeDigest: Uint8Array;
      readonly scope: GrantScopeArguments;
      readonly salt: Uint8Array;
    }
  | { readonly circuit: 'revoke_grant'; readonly grantId: Uint8Array };

/** The arguments of `issue_grant` between `grant_id` and `scope_salt`, in the contract's order. */
export type GrantScopeArguments = readonly [
  opWithdrawUnshielded: boolean,
  opWithdrawShielded: boolean,
  opWithdrawShieldedToContract: boolean,
  read: boolean,
  color: Uint8Array,
  recipientKind: bigint,
  recipient: Uint8Array,
  maxCoinValue: bigint,
  perCallCap: bigint,
  cap: bigint,
  expiresAt: bigint,
  rpIdHash: Uint8Array,
  readPkHash: Uint8Array,
  windowLength: bigint,
  windowCap: bigint,
  caller: { readonly is_some: boolean; readonly value: { readonly bytes: Uint8Array } },
];

export interface OwnerCallInput extends Pick<
  AccCallInput,
  'artifact' | 'contract' | 'networkId' | 'ttlSeconds'
> {
  /** The `ledger` function of the module that `artifact` pins. */
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  readonly address: ContractAddress;
  readonly signer: OwnerSigner;
  readonly options?: CallOptions;
}

export interface BuiltOwnerCall {
  readonly transaction: UnprovenTransaction;
  /** The circuit's name in the artifact, for the prover. */
  readonly circuit: string;
  /** The change of a shielded withdraw. `undefined` when it spends the whole coin. */
  readonly change: CoinDescription | undefined;
  /** The `auth_nonce` that the signature covers. */
  readonly authNonce: bigint;
}

/** Nothing was signed. */
export class AccountMissingError extends PassportError {
  readonly _tag = 'AccountMissingError';
  readonly code = 'ACCOUNT_MISSING';

  constructor() {
    super('The indexer shows no contract at the account address.');
    this.name = 'AccountMissingError';
  }
}

function challengeArgs(call: OwnerCall) {
  switch (call.circuit) {
    case 'withdraw_unshielded':
      return { color: call.color, amount: call.amount, recipient: call.recipient.address };
    case 'withdraw_shielded':
      return {
        recipient: call.recipient.coinPublicKey,
        color: call.color,
        amount: call.amount,
        coin: call.coin,
      };
    case 'append_inbox':
      return { entry: call.entry };
    case 'issue_grant':
      return { grantId: call.grantId, scopeDigest: call.scopeDigest };
    case 'revoke_grant':
      return { grantId: call.grantId };
  }
}

/** The arguments of `<call.circuit>_with_p256`, in the contract's order. */
export function ownerCallArguments(call: OwnerCall, auth: unknown): readonly unknown[] {
  switch (call.circuit) {
    case 'withdraw_unshielded':
      return [call.color, call.amount, { bytes: call.recipient.address }, auth];
    case 'withdraw_shielded':
      return [{ bytes: call.recipient.coinPublicKey }, call.color, call.amount, auth];
    case 'append_inbox':
      return [call.entry, auth];
    case 'issue_grant':
      return [call.grantId, ...call.scope, call.salt, auth];
    case 'revoke_grant':
      return [call.grantId, auth];
  }
}

/** The challenge that the signer of `call` signs, at `authNonce`. */
export function ownerChallenge(
  call: OwnerCall,
  context: {
    readonly address: ContractAddress;
    readonly publicKey: Uint8Array;
    readonly authNonce: bigint;
  },
): Uint8Array {
  return deviceChallenge('p256', call.circuit, challengeArgs(call), context).bytes;
}

const isCoin = (value: unknown): value is CoinDescription => {
  if (typeof value !== 'object' || value === null) return false;
  const { nonce, color, value: amount } = value as Record<string, unknown>;
  return nonce instanceof Uint8Array && color instanceof Uint8Array && typeof amount === 'bigint';
};

// The circuit returns `Maybe<ShieldedCoinInfo>`.
function changeOf(result: unknown, call: OwnerCall & { circuit: 'withdraw_shielded' }) {
  const maybe = (typeof result === 'object' && result !== null ? result : {}) as Record<
    string,
    unknown
  >;
  if (maybe.is_some === false && call.amount === call.coin.value) return undefined;
  const { value } = maybe;
  if (maybe.is_some !== true || !isCoin(value))
    throw new RangeError('The withdraw gave no change coin.');
  if (value.value !== call.coin.value - call.amount || toHex(value.color) !== toHex(call.color)) {
    throw new RangeError('The change coin is not what the input keeps.');
  }
  return { nonce: value.nonce.slice(), color: value.color.slice(), value: value.value };
}

/**
 * Reads the state at one block, refuses a missing or changed circuit before the prompt, signs, and
 * builds. Throws `StaleNonceError` when another call moved `auth_nonce` during the prompt. Call it
 * again for a retry: a new state has a new `auth_nonce`.
 */
export async function buildOwnerCall(
  input: OwnerCallInput,
  call: OwnerCall,
): Promise<BuiltOwnerCall> {
  const circuit = `${call.circuit}_with_${input.signer.arm}`;
  const read = await input.indexer.callInputs(input.address, input.options);
  if (read === undefined) throw new AccountMissingError();
  await checkAccCircuits(input.artifact, read.state.bytes, [circuit]);
  const ledger = await readAccountLedger(read.state.bytes, input.ledger);
  const { device_epoch: deviceEpoch, devices } = readDeviceLedger(ledger);
  const authNonce = ledger.auth_nonce;
  const challenge = ownerChallenge(call, {
    address: input.address,
    publicKey: input.signer.publicKey,
    authNonce,
  });
  const state = { address: input.address, authNonce, deviceEpoch, devices };
  const auth = await input.signer.authorize(challenge, state, input.options);
  // The prompt can be long, and the node refuses a stale nonce only after the proof.
  const fresh = await input.indexer.callInputs(input.address, input.options);
  if (fresh === undefined) throw new AccountMissingError();
  assertFresh({ authNonce }, (await readAccountLedger(fresh.state.bytes, input.ledger)).auth_nonce);
  const shielded = call.circuit === 'withdraw_shielded' ? call : undefined;
  // midnight-js encrypts a user output to the call's own key pair, so a shielded send uses the recipient's.
  const keys = shielded
    ? {
        coinPublicKey: toHex(shielded.recipient.coinPublicKey),
        encryptionPublicKey: toHex(shielded.recipient.encryptionPublicKey),
      }
    : { coinPublicKey: '00'.repeat(32), encryptionPublicKey: '00'.repeat(32) };
  const built = await buildAccCall({
    artifact: input.artifact,
    contract: input.contract,
    witnesses: shielded ? heldCoinWitness(shielded.store, shielded.coin) : NO_HELD_COIN,
    state: fresh.state,
    ledgerParameters: fresh.ledgerParameters,
    zswapChainState: fresh.zswapChainState,
    circuit,
    args: ownerCallArguments(call, auth),
    ...keys,
    networkId: input.networkId,
    ttlSeconds: input.ttlSeconds,
  });
  return {
    transaction: { stage: 'unproven', bytes: built.bytes },
    circuit,
    change: shielded ? changeOf(built.result, shielded) : undefined,
    authNonce,
  };
}
