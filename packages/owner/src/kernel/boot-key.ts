import type { JubjubPoint } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  be32,
  type DeviceKey,
  grindJubjubChallenge,
  JUBJUB_ORDER,
  littleEndian,
  randomJubjubScalar,
  toHex,
} from '@midnight-ntwrk/mn-passport-core';
import { DOMAIN_TAGS } from '@midnight-ntwrk/mn-passport-protocol';
import type { SignedBootCircuits } from '../deploy/signed-boot.js';
import { unwrap, wrap, zeroSource, type WrappedKey, type WrapSource } from './account-keys.js';
import { randomBytes } from './web-crypto.js';
import { zeroize } from './zeroize.js';

type BootKeyCircuits = Pick<
  SignedBootCircuits,
  'challenge_signed_boot_jubjub' | 'compute_public_point_with_jubjub'
>;

/** The JubJub arguments of `activate_initial_passkey`. */
export interface BootApproval {
  readonly sigR: JubjubPoint;
  readonly sigS: bigint;
  readonly grindNonce: bigint;
}

/** The temporary key of a mode 1 birth. Its one use is to approve the first passkey. */
export class TemporaryBootKey {
  #secret: bigint | undefined;
  readonly publicKey: JubjubPoint;
  readonly #circuits: BootKeyCircuits;
  readonly #random: (length: number) => Uint8Array;

  private constructor(
    circuits: BootKeyCircuits,
    random: (length: number) => Uint8Array,
    secret: bigint = randomJubjubScalar(random),
  ) {
    this.#circuits = circuits;
    this.#random = random;
    this.#secret = secret;
    this.publicKey = circuits.compute_public_point_with_jubjub(secret);
  }

  /** Only a test replaces `random`. */
  static create(
    circuits: BootKeyCircuits,
    random: (length: number) => Uint8Array = randomBytes,
  ): TemporaryBootKey {
    return new TemporaryBootKey(circuits, random);
  }

  /** `undefined` for a wrap that this source and public key do not open. Zeros a PRF output. */
  static async open(
    circuits: BootKeyCircuits,
    source: WrapSource,
    wrapped: WrappedKey,
  ): Promise<TemporaryBootKey | undefined> {
    let secret: Uint8Array | undefined;
    try {
      secret = await unwrap(source, DOMAIN_TAGS.temporaryWrap, wrapped);
      if (secret === undefined) return undefined;
      const key = new TemporaryBootKey(circuits, randomBytes, BigInt(`0x${toHex(secret)}`));
      const { x, y } = key.publicKey;
      return toHex(Uint8Array.of(...be32(x), ...be32(y))) === toHex(wrapped.publicKey)
        ? key
        : undefined;
    } finally {
      if (secret !== undefined) zeroize(secret);
      zeroSource(source);
    }
  }

  /** A Schnorr signature over `intent`, the output of `signedBootIntent`. */
  approve(intent: Uint8Array): BootApproval {
    if (this.#secret === undefined) throw new Error('The temporary boot key was disposed.');
    const r = randomJubjubScalar(this.#random);
    const sigR = this.#circuits.compute_public_point_with_jubjub(r);
    const { bytes, grindNonce } = grindJubjubChallenge((nonce) =>
      this.#circuits.challenge_signed_boot_jubjub(sigR, this.publicKey, intent, nonce),
    );
    const sigS = (r + littleEndian(bytes) * this.#secret) % JUBJUB_ORDER;
    return { sigR, sigS, grindNonce };
  }

  /** The scalar under the device key, bound to `x ‖ y` of the public key. */
  async wrap(device: DeviceKey): Promise<WrappedKey> {
    if (this.#secret === undefined) throw new Error('The temporary boot key was disposed.');
    const { x, y } = this.publicKey;
    const secret = be32(this.#secret);
    try {
      return await wrap(
        device,
        DOMAIN_TAGS.temporaryWrap,
        Uint8Array.of(...be32(x), ...be32(y)),
        secret,
      );
    } finally {
      zeroize(secret);
    }
  }

  dispose(): void {
    this.#secret = undefined;
  }
}
