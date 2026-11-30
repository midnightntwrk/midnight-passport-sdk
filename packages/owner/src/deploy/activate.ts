import type { AccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  checkP256Assertion,
  p256AuthArgument,
  toHex,
  type CallInputs,
  type WebAuthnPolicy,
} from '@midnight-ntwrk/mn-passport-core';
import { fromHex } from '../bytes.js';
import type { TemporaryBootKey } from '../kernel/index.js';
import { passkeyProvider, type PasskeySite } from '../passkey.js';
import { contractPoint, contractPolicy } from './birth.js';
import { ACTIVATION_CIRCUIT } from './plan.js';
import type { AnyBirthRecord, SignedBirthRecord } from './record.js';
import { signedBootIntent, type SignedBootCircuits } from './signed-boot.js';

export interface ActivationOptions {
  readonly artifact: AccArtifact;
  /** The `Contract` class of the ACC module that `artifact` pins. */
  readonly contract: new (witnesses: never) => object;
  readonly networkId: string;
}

type ActivationCall = (
  record: AnyBirthRecord,
  inputs: CallInputs,
  ttlSeconds: number,
  keep: (approved: SignedBirthRecord) => Promise<void>,
) => Promise<Uint8Array>;

async function buildActivation(
  options: ActivationOptions,
  inputs: CallInputs,
  ttlSeconds: number,
  circuit: string,
  args: readonly unknown[],
): Promise<Uint8Array> {
  // midnight-js loads only when a page activates, not with the entry of the app.
  const { NO_HELD_COIN, buildAccCall } = await import('@midnight-ntwrk/mn-passport-core/chain');
  const { bytes } = await buildAccCall({
    artifact: options.artifact,
    contract: options.contract,
    witnesses: NO_HELD_COIN,
    state: inputs.state,
    ledgerParameters: inputs.ledgerParameters,
    zswapChainState: inputs.zswapChainState,
    circuit,
    args,
    // Activation moves no shielded coin, so any well-formed keys do.
    coinPublicKey: '00'.repeat(32),
    encryptionPublicKey: '00'.repeat(32),
    networkId: options.networkId,
    ttlSeconds,
  });
  return bytes;
}

/**
 * Builds the unproven activation of a mode 0 record's passkey. It needs no prompt: only the
 * committed key can activate.
 */
export function activationCall(options: ActivationOptions): ActivationCall {
  return async (record, inputs, ttlSeconds) => {
    if (record.version !== 1) throw new RangeError('This call activates a mode 0 record only.');
    if (record.salt === undefined) throw new RangeError('The record has no boot salt left.');
    const policy = { rpIdHash: fromHex(record.passkey.rpIdHash), origin: record.passkey.origin };
    return buildActivation(options, inputs, ttlSeconds, ACTIVATION_CIRCUIT[0], [
      contractPoint(fromHex(record.passkey.publicKey)),
      fromHex(record.salt),
      contractPolicy(policy),
    ]);
  };
}

export interface SignedActivationOptions {
  readonly circuits: Pick<
    SignedBootCircuits,
    'derive_signed_boot_intent' | 'challenge_signed_boot_passkey'
  >;
  readonly temporary: TemporaryBootKey;
  readonly site: PasskeySite;
}

const targetOf = (
  record: SignedBirthRecord,
  circuits: SignedActivationOptions['circuits'],
): { publicKey: Uint8Array; policy: WebAuthnPolicy; intent: Uint8Array } => {
  if (record.passkey === undefined) throw new RangeError('The record has no passkey yet.');
  const publicKey = fromHex(record.passkey.publicKey);
  const policy = { rpIdHash: fromHex(record.policy.rpIdHash), origin: record.policy.origin };
  const intent = signedBootIntent(circuits, {
    network: fromHex(record.network),
    address: record.address,
    boot: fromHex(record.boot),
    passkey: publicKey,
    policy,
  });
  return { publicKey, policy, intent };
};

/** The record with the approval of its activation, after one prompt. */
export async function approveActivation(
  record: SignedBirthRecord,
  options: SignedActivationOptions,
): Promise<SignedBirthRecord> {
  if (record.passkey === undefined) throw new RangeError('The record has no passkey yet.');
  const { publicKey, policy, intent } = targetOf(record, options.circuits);
  const challenge = options.circuits.challenge_signed_boot_passkey(intent);
  const assertion = await passkeyProvider({
    ...options.site,
    credentialId: fromHex(record.passkey.credentialId),
    publicKey,
  }).sign(challenge);
  if (assertion.scheme !== 'p256') throw new TypeError('The passkey gave another scheme.');
  // The boot commits to the record's policy, so the check uses it and not the site's.
  checkP256Assertion(assertion, {
    challenge,
    publicKey,
    policy,
    originLength: options.site.originLength,
  });
  // Only after the check: the temporary key signs any intent that it gets.
  const { sigR, sigS, grindNonce } = options.temporary.approve(intent);
  return {
    ...record,
    approval: {
      intent: toHex(intent),
      assertion: {
        authenticatorData: toHex(assertion.authenticatorData),
        clientDataJSON: toHex(assertion.clientDataJSON),
        signature: toHex(assertion.signature),
      },
      temporary: {
        sigR: { x: sigR.x.toString(), y: sigR.y.toString() },
        sigS: sigS.toString(),
        grindNonce: grindNonce.toString(),
      },
    },
  };
}

/** The arguments of `activate_initial_passkey`, from the stored approval. No prompt. */
export function signedActivationArguments(
  record: SignedBirthRecord,
  options: Pick<SignedActivationOptions, 'circuits' | 'site'>,
): readonly unknown[] {
  const { approval } = record;
  if (approval === undefined) throw new RangeError('The record has no approval yet.');
  const { publicKey, policy, intent } = targetOf(record, options.circuits);
  // A retry must not approve another passkey than the one that the user approved.
  if (approval.intent !== toHex(intent)) {
    throw new RangeError('The stored approval is for another activation.');
  }
  const { assertion, temporary } = approval;
  const auth = p256AuthArgument(
    {
      scheme: 'p256',
      signature: fromHex(assertion.signature),
      authenticatorData: fromHex(assertion.authenticatorData),
      clientDataJSON: fromHex(assertion.clientDataJSON),
    },
    {
      challenge: options.circuits.challenge_signed_boot_passkey(intent),
      publicKey,
      policy,
      originLength: options.site.originLength,
      useCounter: 0n,
    },
  );
  const temporaryPk = record.temporary.publicKey;
  return [
    {
      x: BigInt(`0x${temporaryPk.slice(0, 64)}`),
      y: BigInt(`0x${temporaryPk.slice(64)}`),
    },
    auth.pk,
    auth.policy,
    { x: BigInt(temporary.sigR.x), y: BigInt(temporary.sigR.y) },
    BigInt(temporary.sigS),
    BigInt(temporary.grindNonce),
    auth.authenticator_data,
    auth.sig,
    auth.chrome_grease,
  ];
}

/**
 * Builds the unproven activation of a mode 1 record. With no stored approval, it asks for one
 * passkey assertion and gives the approved record to `keep` before it builds. A stored approval
 * needs no prompt.
 */
export function signedActivationCall(
  options: ActivationOptions & SignedActivationOptions,
): ActivationCall {
  return async (record, inputs, ttlSeconds, keep) => {
    if (record.version !== 2) throw new RangeError('This call activates a mode 1 record only.');
    const circuit = ACTIVATION_CIRCUIT[1];
    let approved = record;
    if (record.approval === undefined) {
      // The prompt is wasted on an account that lacks the pinned circuit.
      const { checkAccCircuits } = await import('@midnight-ntwrk/mn-passport-core/chain');
      await checkAccCircuits(options.artifact, inputs.state.bytes, [circuit]);
      approved = await approveActivation(record, options);
      await keep(approved);
    }
    const args = signedActivationArguments(approved, options);
    return buildActivation(options, inputs, ttlSeconds, circuit, args);
  };
}
