import type { JubjubPoint, Secp256r1Point } from '@midnight-ntwrk/compact-runtime';
import type { ContractAddress, WebAuthnPolicy } from '@midnight-ntwrk/mn-passport-core';
import { midnightChainId } from '@midnight-ntwrk/mn-passport-protocol';
import { ascii, fromHex } from '../bytes.js';
import { contractPoint, contractPolicy, type ContractPolicy } from './birth.js';

/** The signed-bootstrap pure circuits of the compiled ACC module. */
export interface SignedBootCircuits {
  derive_bootstrap_network(
    idLength: bigint,
    id41: Uint8Array,
    genesis: Uint8Array,
    anchorHeight: bigint,
    anchorHash: Uint8Array,
  ): Uint8Array;
  derive_signed_boot_commitment(
    network: Uint8Array,
    temporaryPk: JubjubPoint,
    policy: ContractPolicy,
  ): Uint8Array;
  derive_signed_boot_intent(
    network: Uint8Array,
    selfAddr: { bytes: Uint8Array },
    bootCommitment: Uint8Array,
    pk: Secp256r1Point,
    policy: ContractPolicy,
    epoch: bigint,
    nonce: bigint,
  ): Uint8Array;
  challenge_signed_boot_passkey(intent: Uint8Array): Uint8Array;
  challenge_signed_boot_jubjub(
    sigR: JubjubPoint,
    temporaryPk: JubjubPoint,
    intent: Uint8Array,
    grindNonce: bigint,
  ): Uint8Array;
  compute_public_point_with_jubjub(scalar: bigint): JubjubPoint;
}

export interface BootstrapNetwork {
  /** Lowercase CAIP-2, such as `midnight:preview`. */
  readonly caip2Id: string;
  readonly genesisHash: Uint8Array;
  /** Default: 0, with the genesis hash. */
  readonly anchorHeight?: bigint;
  readonly anchorHash?: Uint8Array;
}

const ID_BYTES = 41;
const isZero = (bytes: Uint8Array): boolean => bytes.every((b) => b === 0);
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The network domain that the constructor seals. Throws `RangeError` on a config that is not canonical. */
export function bootstrapNetwork(
  circuits: Pick<SignedBootCircuits, 'derive_bootstrap_network'>,
  network: BootstrapNetwork,
): Uint8Array {
  const { caip2Id, genesisHash, anchorHeight = 0n, anchorHash = genesisHash } = network;
  // One spelling per network, else two configs of one chain give two domains. The caller checks
  // the registry.
  midnightChainId(caip2Id, { allowUnregistered: true });
  if (isZero(genesisHash) || isZero(anchorHash)) {
    throw new RangeError('The genesis and anchor hashes must not be zero.');
  }
  if (anchorHeight === 0n && !sameBytes(genesisHash, anchorHash)) {
    throw new RangeError('An anchor at height 0 must be the genesis block.');
  }
  const id = ascii(caip2Id);
  const id41 = new Uint8Array(ID_BYTES);
  id41.set(id);
  return circuits.derive_bootstrap_network(
    BigInt(id.length),
    id41,
    genesisHash,
    anchorHeight,
    anchorHash,
  );
}

/** The constructor's `boot` for a mode 1 birth. */
export function signedBootCommitment(
  circuits: Pick<SignedBootCircuits, 'derive_signed_boot_commitment'>,
  network: Uint8Array,
  temporaryKey: JubjubPoint,
  policy: WebAuthnPolicy,
): Uint8Array {
  return circuits.derive_signed_boot_commitment(network, temporaryKey, contractPolicy(policy));
}

export interface SignedBootTarget {
  readonly network: Uint8Array;
  readonly address: ContractAddress;
  readonly boot: Uint8Array;
  /** The passkey's `x ‖ y`, 64 bytes, big-endian. */
  readonly passkey: Uint8Array;
  readonly policy: WebAuthnPolicy;
}

/** The intent that the temporary key approves. It installs `passkey` on `address` only. */
export function signedBootIntent(
  circuits: Pick<SignedBootCircuits, 'derive_signed_boot_intent'>,
  target: SignedBootTarget,
): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(target.address)) {
    throw new RangeError('address must be 64 lowercase hex digits.');
  }
  const address = fromHex(target.address);
  // `activate_initial_passkey` asserts device epoch 0 and auth nonce 0.
  return circuits.derive_signed_boot_intent(
    target.network,
    { bytes: address },
    target.boot,
    contractPoint(target.passkey),
    contractPolicy(target.policy),
    0n,
    0n,
  );
}
