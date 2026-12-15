import { secp256k1 } from '@noble/curves/secp256k1.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { CancelledError } from '../seams/errors.js';
import type { CallOptions } from '../seams/common.js';
import type { KeyProvider } from '../seams/key-provider.js';
import {
  JUBJUB_GENERATOR,
  JUBJUB_ORDER,
  be32,
  bigEndian,
  envelopeDigest,
  littleEndian,
  randomJubjubScalar,
} from './challenge.js';

export interface SoftwareKeyOptions {
  readonly scheme: 'k256' | 'jubjub';
  /** 32 bytes, big-endian. The provider keeps a copy. */
  readonly secretKey: Uint8Array;
}

export type SoftwareK256Provider = KeyProvider & { readonly scheme: 'k256'; readonly envelope: 0 };
export type SoftwareJubjubProvider = KeyProvider & { readonly scheme: 'jubjub' };

const checkAbort = (callOptions?: CallOptions): void => {
  if (callOptions?.signal?.aborted) throw new CancelledError('caller');
};

function jubjubProvider(secretKey: Uint8Array): SoftwareJubjubProvider {
  const sk = bigEndian(secretKey);
  if (secretKey.length !== 32 || sk === 0n || sk >= JUBJUB_ORDER) {
    throw new RangeError('secretKey must be a JubJub scalar from 1 to r - 1.');
  }
  const pointBytes = (p: typeof JUBJUB_GENERATOR): Uint8Array => {
    const { x, y } = p.toAffine();
    return Uint8Array.from([...be32(x), ...be32(y)]);
  };
  const publicKey = pointBytes(JUBJUB_GENERATOR.multiply(sk));
  return {
    scheme: 'jubjub',
    publicKey: async (callOptions?: CallOptions) => {
      checkAbort(callOptions);
      return publicKey.slice();
    },
    sign: async (challenge, callOptions?: CallOptions) => {
      checkAbort(callOptions);
      const k = randomJubjubScalar(randomBytes);
      const commitment = pointBytes(JUBJUB_GENERATOR.multiply(k));
      const { bytes, grindNonce } = challenge.bind(commitment);
      const response = be32((k + littleEndian(bytes) * sk) % JUBJUB_ORDER);
      return { scheme: 'jubjub', commitment, response, grindNonce };
    },
  };
}

function k256Provider(secretKey: Uint8Array): SoftwareK256Provider {
  if (!secp256k1.utils.isValidSecretKey(secretKey)) {
    throw new RangeError('secretKey must be a secp256k1 scalar from 1 to n - 1.');
  }
  // Uncompressed SEC 1 is 0x04, x, y. The seam takes x and y only.
  const publicKey = secp256k1.getPublicKey(secretKey, false).slice(1);
  return {
    scheme: 'k256',
    envelope: 0,
    publicKey: async (callOptions?: CallOptions) => {
      checkAbort(callOptions);
      return publicKey.slice();
    },
    sign: async (challenge: Uint8Array, callOptions?: CallOptions) => {
      checkAbort(callOptions);
      const digest = envelopeDigest(0, challenge);
      const signature = secp256k1.sign(digest, secretKey, { prehash: false });
      return { scheme: 'k256', envelope: 0, signature };
    },
  };
}

/**
 * A key in memory. It has no prompt, so only an abort cancels it. k256 signs on envelope 0. A
 * JubJub signature uses a fresh random nonce from `crypto.getRandomValues`.
 */
export function createSoftwareKeyProvider(
  options: SoftwareKeyOptions & { readonly scheme: 'k256' },
): SoftwareK256Provider;
export function createSoftwareKeyProvider(
  options: SoftwareKeyOptions & { readonly scheme: 'jubjub' },
): SoftwareJubjubProvider;
export function createSoftwareKeyProvider(
  options: SoftwareKeyOptions,
): SoftwareK256Provider | SoftwareJubjubProvider {
  const secretKey = options.secretKey.slice();
  return options.scheme === 'jubjub' ? jubjubProvider(secretKey) : k256Provider(secretKey);
}
