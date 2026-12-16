import { createHash } from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';
import {
  CancelledError,
  webauthnChallenge,
  webauthnClientData,
  type Platform,
  type WebAuthn,
  type WebAuthnGetOptions,
  type WebAuthnPrfValues,
} from '@passport-internal/core';
import type { PrfInputs, SessionPasskey } from '@passport-internal/owner';

export const origin = 'https://preview.midnightpassport.com';
export const site = { rpId: new URL(origin).hostname, origin, originLength: origin.length };

// The SPKI header of an uncompressed P-256 key.
const SPKI = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

export interface FakeAuthenticator {
  readonly secretKey: Uint8Array;
  /** Changes the client data of each create. */
  createClientData?: (fields: Record<string, unknown>) => Record<string, unknown> | string;
  createdPublicKey?: (spki: Uint8Array) => Uint8Array | undefined;
  /** The create gives PRF outputs, as some authenticators do. */
  prfAtCreate?: boolean;
  createdPrf?: WebAuthnPrfValues | undefined;
  /** Each get adds Chrome's GREASE member when this is true. */
  grease: boolean;
  flags: number;
  /** Changes the client data of each assertion. */
  getClientData?: (json: Uint8Array) => Uint8Array;
  signingKey?: Uint8Array;
  prompts: number;
  creates: number;
  lastUserId: Uint8Array | undefined;
  /** A get that it gives `true` for rejects as a dismissed prompt. */
  dismiss?: ((options: WebAuthnGetOptions) => boolean) | undefined;
  /** A get with PRF signs `hmac-secret` output in the authenticator data, as a security key does. */
  securityKey?: boolean;
  /** Each get's options, DER signature, and PRF output, in order. */
  readonly gets: {
    readonly options: WebAuthnGetOptions;
    readonly signature: Uint8Array;
    readonly prf: WebAuthnPrfValues | undefined;
  }[];
}

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();
// CBOR `{"hmac-secret": <32 bytes>}`. The content does not matter to the SDK.
const HMAC_SECRET = Uint8Array.from([
  0xa1,
  0x6b,
  ...Buffer.from('hmac-secret'),
  0x58,
  0x20,
  ...new Uint8Array(32).fill(3),
]);

/** The authenticator's PRF of an `eval` input. */
export const prf = (input: Uint8Array): Uint8Array => input.map((byte) => byte ^ 0x5a);

/** An authenticator in memory with one ES256 credential. Its client data names `at.origin`. */
export function fakeAuthenticator(
  secretKey = new Uint8Array(32).fill(5),
  at: { readonly origin: string } = site,
): {
  authenticator: FakeAuthenticator;
  webauthn: WebAuthn;
} {
  const authenticator: FakeAuthenticator = {
    secretKey,
    prompts: 0,
    creates: 0,
    lastUserId: undefined,
    grease: false,
    flags: 5,
    gets: [],
  };
  const webauthn: WebAuthn = {
    create(options) {
      authenticator.prompts++;
      authenticator.creates++;
      authenticator.lastUserId = options.user.id;
      const fields = {
        type: 'webauthn.create',
        challenge: webauthnChallenge(options.challenge),
        origin: at.origin,
        crossOrigin: false,
      };
      const json = authenticator.createClientData?.(fields) ?? fields;
      const spki = Uint8Array.from([...SPKI, ...p256.getPublicKey(secretKey, false)]);
      const inputs = authenticator.prfAtCreate ? options.prf : undefined;
      authenticator.createdPrf = inputs && {
        first: prf(inputs.first),
        ...(inputs.second ? { second: prf(inputs.second) } : {}),
      };
      return Promise.resolve({
        credentialId: new Uint8Array(16).fill(1),
        clientDataJSON: Buffer.from(typeof json === 'string' ? json : JSON.stringify(json)),
        attestationObject: new Uint8Array(0),
        prf: authenticator.createdPrf,
        userVerified: true,
        publicKey: authenticator.createdPublicKey ? authenticator.createdPublicKey(spki) : spki,
      });
    },
    get(options) {
      authenticator.prompts++;
      if (authenticator.dismiss?.(options)) return Promise.reject(new CancelledError('user'));
      const rpIdHash = sha256(Buffer.from(options.rpId));
      const extensions = authenticator.securityKey === true && options.prf !== undefined;
      const authenticatorData = Uint8Array.from([
        ...rpIdHash,
        authenticator.flags | (extensions ? 0x80 : 0),
        0,
        0,
        0,
        0,
        ...(extensions ? HMAC_SECRET : []),
      ]);
      const plain = webauthnClientData(options.challenge, at.origin, authenticator.grease);
      const clientDataJSON = authenticator.getClientData?.(plain) ?? plain;
      const digest = sha256(Buffer.concat([authenticatorData, sha256(clientDataJSON)]));
      const key = authenticator.signingKey ?? secretKey;
      const signature = p256.sign(digest, key, { prehash: false, format: 'der' });
      const outputs = options.prf && {
        first: prf(options.prf.first),
        ...(options.prf.second ? { second: prf(options.prf.second) } : {}),
      };
      authenticator.gets.push({ options, signature, prf: outputs });
      return Promise.resolve({
        credentialId: options.allowCredentialIds?.[0] ?? new Uint8Array(16).fill(1),
        clientDataJSON,
        authenticatorData,
        signature,
        userHandle: authenticator.lastUserId,
        prf: outputs,
        userVerified: (authenticator.flags & 0x04) !== 0,
      });
    },
  };
  return { authenticator, webauthn };
}

/** A session passkey with the PRF of the fake authenticator. It counts its reads. */
export function prfPasskey(): { reads: number; readPrf: SessionPasskey['readPrf'] } {
  const passkey = {
    reads: 0,
    readPrf: async (inputs: Partial<PrfInputs>) => {
      passkey.reads++;
      return {
        ...(inputs.first && { first: prf(inputs.first) }),
        ...(inputs.second && { second: prf(inputs.second) }),
        userVerified: true,
      };
    },
  };
  return passkey;
}

let counter = 0;
const unused = (): never => {
  throw new Error('not used');
};

/** A platform with only random bytes and the given WebAuthn. */
export function fakePlatform(webauthn: WebAuthn | undefined): Platform {
  return {
    http: unused,
    randomBytes: (length) => Uint8Array.from({ length }, () => ++counter % 256),
    loadRuntimes: unused,
    store: { get: unused, set: unused, delete: unused, keys: unused, wipe: unused },
    webauthn,
  };
}
