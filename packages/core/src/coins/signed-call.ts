import { buildAccCall, checkAccCircuits, NO_HELD_COIN, type AccCallInput } from '../acc-call.js';
import {
  readAccountLedger,
  readDeviceLedger,
  type AccountLedgerOf,
  type DeviceLedger,
} from '../inbox/ledger.js';
import { bigEndian, deviceChallenge } from '../keys/challenge.js';
import { assertFresh } from '../keys/nonce.js';
import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import type { UnprovenTransaction } from '../seams/transaction.js';
import type { OwnerSigner } from './withdraw.js';

/** The account state at the block that a call is built on. */
export interface SignedState extends Pick<DeviceLedger, 'devices'> {
  readonly address: ContractAddress;
  /** The challenge signs over it. */
  readonly authNonce: bigint;
  readonly deviceEpoch: bigint;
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

export interface SignedCallInput extends Pick<
  AccCallInput,
  'artifact' | 'contract' | 'networkId' | 'ttlSeconds'
> {
  /** The `ledger` function of the module that `artifact` pins. */
  readonly ledger: AccountLedgerOf;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  readonly address: ContractAddress;
  readonly options?: CallOptions;
}

/** One signed circuit call. `A` is what the signer gives. */
export interface SignedStep<A> {
  readonly circuit: string;
  readonly challenge: (authNonce: bigint) => Uint8Array;
  readonly authorize: (
    challenge: Uint8Array,
    state: SignedState,
    options?: CallOptions,
  ) => Promise<A>;
  readonly args: (auth: A) => readonly unknown[];
  readonly witnesses?: AccCallInput['witnesses'];
  /** Hex. Zero keys when absent. */
  readonly keys?: { readonly coinPublicKey: string; readonly encryptionPublicKey: string };
}

export interface BuiltSignedCall {
  readonly transaction: UnprovenTransaction;
  /** The circuit's name in the artifact, for the prover. */
  readonly circuit: string;
  /** The circuit's return value in the module's own shape. */
  readonly result: unknown;
  /** The `auth_nonce` that the signature covers. */
  readonly authNonce: bigint;
}

/**
 * Reads the state at one block, refuses a missing or changed circuit before the prompt, signs, and
 * builds. Throws `StaleNonceError` when another call moved `auth_nonce` during the prompt. Call it
 * again for a retry: a new state has a new `auth_nonce`.
 */
export async function buildSignedCall<A>(
  input: SignedCallInput,
  step: SignedStep<A>,
): Promise<BuiltSignedCall> {
  const read = await input.indexer.callInputs(input.address, input.options);
  if (read === undefined) throw new AccountMissingError();
  await checkAccCircuits(input.artifact, read.state.bytes, [step.circuit]);
  const ledger = await readAccountLedger(read.state.bytes, input.ledger);
  const { device_epoch: deviceEpoch, devices } = readDeviceLedger(ledger);
  const authNonce = ledger.auth_nonce;
  const state = { address: input.address, authNonce, deviceEpoch, devices };
  const auth = await step.authorize(step.challenge(authNonce), state, input.options);
  // The prompt can be long, and the node refuses a stale nonce only after the proof.
  const fresh = await input.indexer.callInputs(input.address, input.options);
  if (fresh === undefined) throw new AccountMissingError();
  assertFresh({ authNonce }, (await readAccountLedger(fresh.state.bytes, input.ledger)).auth_nonce);
  const zero = '00'.repeat(32);
  const built = await buildAccCall({
    artifact: input.artifact,
    contract: input.contract,
    witnesses: step.witnesses ?? NO_HELD_COIN,
    state: fresh.state,
    ledgerParameters: fresh.ledgerParameters,
    zswapChainState: fresh.zswapChainState,
    circuit: step.circuit,
    args: step.args(auth),
    coinPublicKey: step.keys?.coinPublicKey ?? zero,
    encryptionPublicKey: step.keys?.encryptionPublicKey ?? zero,
    networkId: input.networkId,
    ttlSeconds: input.ttlSeconds,
  });
  return {
    transaction: { stage: 'unproven', bytes: built.bytes },
    circuit: step.circuit,
    result: built.result,
    authNonce,
  };
}

export interface K256Authorization {
  /** The use counter of the key's live entry that the signer found. */
  readonly useCounter: bigint;
  /** 64 bytes: r and s, each 32 bytes big-endian, over `SHA-256(c)`. */
  readonly signature: Uint8Array;
}

/** An owner key on the k256 arm, always on envelope 0. `owner` makes one from a key provider. */
export interface K256OwnerSigner {
  readonly arm: 'k256';
  /** 64 bytes, `x` then `y`, big-endian. */
  readonly publicKey: Uint8Array;
  /** Can prompt once. */
  authorize(
    challenge: Uint8Array,
    state: SignedState,
    options?: CallOptions,
  ): Promise<K256Authorization>;
}

/** A device operation whose only argument before the signer's part is `entry`. */
export interface DeviceCall {
  readonly operation: 'append_inbox' | 'add_device' | 'remove_device';
  /** 192 bytes for `append_inbox`, else the 32-byte device entry. */
  readonly entry: Uint8Array;
}

// The k256 circuits take `(…, pk, use_counter, sig, envelope)`. The envelope is never the caller's.
function k256Arguments(publicKey: Uint8Array, auth: K256Authorization): readonly unknown[] {
  const { signature } = auth;
  if (signature.length !== 64) throw new RangeError('signature must be 64 bytes.');
  return [
    {
      x: bigEndian(publicKey.subarray(0, 32)),
      y: bigEndian(publicKey.subarray(32)),
      identity: false,
    },
    auth.useCounter,
    { r: bigEndian(signature.subarray(0, 32)), s: bigEndian(signature.subarray(32)) },
    0n,
  ];
}

/** `buildSignedCall` for `<operation>_with_<arm>` of the signer. */
export function buildDeviceCall(
  input: SignedCallInput & { readonly signer: OwnerSigner | K256OwnerSigner },
  call: DeviceCall,
): Promise<BuiltSignedCall> {
  const { signer } = input;
  const challenge = (authNonce: bigint) =>
    deviceChallenge(
      signer.arm,
      call.operation,
      { entry: call.entry },
      {
        address: input.address,
        publicKey: signer.publicKey,
        authNonce,
      },
    ).bytes;
  const circuit = `${call.operation}_with_${signer.arm}`;
  if (signer.arm === 'k256') {
    return buildSignedCall(input, {
      circuit,
      challenge,
      authorize: (c, state, options) => signer.authorize(c, state, options),
      args: (auth) => [call.entry, ...k256Arguments(signer.publicKey, auth)],
    });
  }
  return buildSignedCall(input, {
    circuit,
    challenge,
    authorize: (c, state, options) => signer.authorize(c, state, options),
    args: (auth) => [call.entry, auth],
  });
}
