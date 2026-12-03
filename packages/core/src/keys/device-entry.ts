import { ascii } from '../bytes.js';
import { fromHex } from '../hex.js';
import { bigEndian } from './challenge.js';
import type { WebAuthnPolicy } from './webauthn.js';

/** A P-256 point as the compiled module takes it. */
export interface ContractPoint {
  readonly x: bigint;
  readonly y: bigint;
  readonly identity: boolean;
}

export interface ContractPolicy {
  readonly rp_id_hash: Uint8Array;
  readonly origin: Uint8Array;
}

/** The pure circuit of the compiled ACC module that names a passkey's device entry. */
export interface P256EntryCircuits {
  derive_device_entry_with_p256(
    self: { readonly bytes: Uint8Array },
    pk: ContractPoint,
    policy: ContractPolicy,
    epoch: bigint,
    counter: bigint,
  ): Uint8Array;
}

export interface LiveEntryState {
  readonly authNonce: bigint;
  readonly deviceEpoch: bigint;
  readonly devices: { member(entry: Uint8Array): boolean };
}

/** `publicKey` is 64 bytes, `x` then `y`, big-endian. */
export function contractPoint(publicKey: Uint8Array): ContractPoint {
  if (publicKey.length !== 64) throw new RangeError('A p256 public key is 64 bytes.');
  return {
    x: bigEndian(publicKey.subarray(0, 32)),
    y: bigEndian(publicKey.subarray(32)),
    identity: false,
  };
}

export function contractPolicy(policy: WebAuthnPolicy): ContractPolicy {
  return { rp_id_hash: policy.rpIdHash, origin: ascii(policy.origin) };
}

/** The use counter whose entry in the ledger's epoch is live, or `undefined`. */
export function liveCounter(
  state: Pick<LiveEntryState, 'authNonce' | 'devices'>,
  entryAt: (counter: bigint) => Uint8Array,
): bigint | undefined {
  // Each signature moves the entry's counter and `auth_nonce` together, so a live counter is at
  // most `auth_nonce`. The search starts there.
  for (let counter = state.authNonce; counter >= 0n; counter--) {
    if (state.devices.member(entryAt(counter))) return counter;
  }
  return undefined;
}

/** The use counter of the passkey's live device entry, or `undefined` when it has none. */
export function liveUseCounter(
  module: { readonly pureCircuits: P256EntryCircuits },
  passkey: {
    readonly address: string;
    readonly publicKey: Uint8Array;
    readonly policy: WebAuthnPolicy;
  },
  state: LiveEntryState,
): bigint | undefined {
  const pk = contractPoint(passkey.publicKey);
  const policy = contractPolicy(passkey.policy);
  const address = fromHex(passkey.address);
  if (address === undefined) throw new RangeError('address must be hex.');
  const self = { bytes: address };
  return liveCounter(state, (counter) =>
    module.pureCircuits.derive_device_entry_with_p256(self, pk, policy, state.deviceEpoch, counter),
  );
}
