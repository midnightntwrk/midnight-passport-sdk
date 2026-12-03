import { bytesToNumberLE } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { isBase64url, toBase64url } from './base64url.js';
import { DOMAIN_TAGS } from './domain-tags.js';
import { hasMembers, isHex32, isMembers, isUint, readJsonParam } from './members.js';
import type { Members } from './members.js';
import { readRequestedGrants, requestedGrantsJson } from './grant-scope.js';
import type { RequestedGrant } from './grant-scope.js';
import { checkProtocolVersion } from './version.js';
import type { ProtocolVersion } from './version.js';

/** The MIP error codes that the request and its proof can cause. */
export type GrantRequestError =
  | 'invalid_request'
  | 'unsupported_version'
  | 'unsupported_scheme'
  | 'invalid_scope'
  | 'origin_mismatch'
  | 'invalid_proof';

/** `pk` is 128 lowercase hex: `x || y`, each coordinate 32 bytes little-endian. */
export type GranteeKey =
  | { readonly scheme: 'ecdsa_secp256r1_webauthn' | 'schnorr_jubjub'; readonly pk: string }
  | { readonly scheme: 'ecdsa_secp256k1_sha256'; readonly envelope: 0 | 1; readonly pk: string };

/** The members of every profile. Hex is lowercase with no `0x`. */
export interface GrantRequestCore {
  readonly v: ProtocolVersion;
  /** CAIP-2. */
  readonly chain: string;
  /** The authorizer origin. */
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
  readonly client_id: string;
  readonly account?: string;
  readonly grantee: GranteeKey;
  readonly grants: readonly RequestedGrant[];
  /** X25519, when `read` is asked or implied. */
  readonly read_pk?: string;
  /** 32 random bytes, used once. */
  readonly nonce: string;
}

/** A profile adds its binding members `B`. */
export type GrantRequest<B extends object> = GrantRequestCore & B;

export interface BindingReader<B extends object> {
  /** The members the binding adds to the core set. */
  readonly members: readonly string[];
  read(object: Members): B | GrantRequestError;
}

/** The possession proof. It travels beside the request, never inside it. */
export type GrantProof =
  | {
      readonly type: 'webauthn';
      readonly client_data_json: string;
      readonly authenticator_data: string;
      /** ASN.1 DER. */
      readonly signature: string;
      readonly credential_pk?: string;
      readonly key_signature?: string;
    }
  | { readonly type: 'signature'; readonly key_signature: string };

export type GrantRequestDecode<B extends object> =
  | { readonly ok: true; readonly request: GrantRequest<B>; readonly digest: Uint8Array }
  | { readonly ok: false; readonly error: GrantRequestError };

export type GrantProofDecode =
  | { readonly ok: true; readonly proof: GrantProof }
  | { readonly ok: false; readonly error: 'invalid_request' };

const CORE = ['v', 'chain', 'aud', 'iat', 'exp', 'client_id', 'grantee', 'grants', 'nonce'];
const OPTIONAL = ['account', 'read_pk'];
const TAG = new Uint8Array(64);
TAG.set(Uint8Array.from(DOMAIN_TAGS.grantRequest, (char) => char.charCodeAt(0)));
const HEX64 = /^[0-9a-f]{128}$/;
const isKey = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);
const SIGNATURE = /^(?:[0-9a-f]{128}|[0-9a-f]{192})$/;
const X25519_P = 2n ** 255n - 19n;
// The canonical X25519 points of order 1, 2, 4 and 8. Each gives an all-zero shared secret.
const LOW_ORDER: ReadonlySet<string> = new Set([
  '00'.repeat(32),
  `01${'00'.repeat(31)}`,
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  `ec${'ff'.repeat(30)}7f`,
]);
const isReadPk = (value: unknown): value is string =>
  isHex32(value) && !LOW_ORDER.has(value) && bytesToNumberLE(hexToBytes(value)) < X25519_P;

/** `base64url(JSON)`. Throws `RangeError` on a non-ASCII member. */
export function jsonParam(value: object): string {
  const text = JSON.stringify(value);
  if (!/^[\x20-\x7e]*$/.test(text)) throw new RangeError('A grant message must be ASCII.');
  return toBase64url(Uint8Array.from(text, (char) => char.charCodeAt(0)));
}

/** The `request` parameter. Sign and send this exact string; never serialize the request again. */
export function encodeGrantRequest<B extends object>(request: GrantRequest<B>): string {
  return jsonParam({ ...request, grants: requestedGrantsJson(request.grants) });
}

export function encodeGrantProof(proof: GrantProof): string {
  return jsonParam(proof);
}

/** The challenge of the possession proof, over the `request` parameter as sent. */
export function grantRequestDigest(request: string): Uint8Array {
  if (!isBase64url(request)) throw new RangeError('request must be unpadded base64url.');
  const text = Uint8Array.from(request, (char) => char.charCodeAt(0));
  return sha256(concatBytes(TAG, text));
}

function readVersion(value: unknown): ProtocolVersion | undefined {
  if (!isMembers(value) || !hasMembers(value, ['major', 'minor'])) return undefined;
  const { major, minor } = value;
  return isUint(major) && isUint(minor) ? { major, minor } : undefined;
}

function readGrantee(value: unknown): GranteeKey | GrantRequestError {
  if (!isMembers(value) || typeof value.scheme !== 'string') return 'invalid_request';
  const { scheme, envelope, pk } = value;
  if (scheme === 'ecdsa_secp256k1_sha256') {
    if (!hasMembers(value, ['scheme', 'envelope', 'pk'])) return 'invalid_request';
    return (envelope === 0 || envelope === 1) && isKey(pk)
      ? { scheme, envelope, pk }
      : 'invalid_request';
  }
  if (scheme !== 'ecdsa_secp256r1_webauthn' && scheme !== 'schnorr_jubjub') {
    return 'unsupported_scheme';
  }
  return hasMembers(value, ['scheme', 'pk']) && isKey(pk) ? { scheme, pk } : 'invalid_request';
}

/**
 * Hashes `request` as received, then reads it. Another major or a newer minor is unsupported.
 */
export function decodeGrantRequest<B extends object>(
  request: string,
  binding: BindingReader<B>,
): GrantRequestDecode<B> {
  const fail = (error: GrantRequestError) => ({ ok: false, error }) as const;
  if (!isBase64url(request)) return fail('invalid_request');
  const digest = grantRequestDigest(request);
  const object = readJsonParam(request);
  if (object === undefined) return fail('invalid_request');
  // The MIP sends a whole number, an older layout that this reader does not read.
  if (isUint(object.v)) return fail('unsupported_version');
  const v = readVersion(object.v);
  if (v === undefined) return fail('invalid_request');
  const version = checkProtocolVersion(v);
  if (!version.ok) return fail('unsupported_version');
  if (!hasMembers(object, [...CORE, ...OPTIONAL, ...binding.members], CORE)) {
    return fail('invalid_request');
  }
  const { chain, aud, iat, exp, client_id, account, read_pk, nonce } = object;
  if (
    typeof chain !== 'string' ||
    typeof aud !== 'string' ||
    !isUint(iat) ||
    !isUint(exp) ||
    typeof client_id !== 'string' ||
    (account !== undefined && !isHex32(account)) ||
    (read_pk !== undefined && !isReadPk(read_pk)) ||
    !isHex32(nonce)
  ) {
    return fail('invalid_request');
  }
  const grantee = readGrantee(object.grantee);
  if (typeof grantee === 'string') return fail(grantee);
  const grants = readRequestedGrants(object.grants);
  if (typeof grants === 'string') return fail(grants);
  if (read_pk === undefined && grants.some((grant) => grant.scope.read)) {
    return fail('invalid_request');
  }
  const bound = binding.read(object);
  if (typeof bound === 'string') return fail(bound);
  const core: GrantRequestCore = {
    v,
    chain,
    aud,
    iat,
    exp,
    client_id,
    ...(account === undefined ? {} : { account }),
    grantee,
    grants,
    ...(read_pk === undefined ? {} : { read_pk }),
    nonce,
  };
  return { ok: true, request: { ...core, ...bound }, digest };
}

const isBytesMember = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && isBase64url(value);

export function decodeGrantProof(proof: string): GrantProofDecode {
  const fail = { ok: false, error: 'invalid_request' } as const;
  const object = readJsonParam(proof);
  if (object === undefined) return fail;
  const { type, client_data_json, authenticator_data, signature, credential_pk, key_signature } =
    object;
  const keySignature = typeof key_signature === 'string' && SIGNATURE.test(key_signature);
  if (type === 'signature') {
    return hasMembers(object, ['type', 'key_signature']) && keySignature
      ? { ok: true, proof: { type, key_signature } }
      : fail;
  }
  const webauthn = ['type', 'client_data_json', 'authenticator_data', 'signature'];
  if (
    type !== 'webauthn' ||
    !hasMembers(object, [...webauthn, 'credential_pk', 'key_signature'], webauthn) ||
    !isBytesMember(client_data_json) ||
    !isBytesMember(authenticator_data) ||
    !isBytesMember(signature) ||
    (credential_pk !== undefined && !isKey(credential_pk)) ||
    (key_signature !== undefined && !keySignature)
  ) {
    return fail;
  }
  return {
    ok: true,
    proof: {
      type,
      client_data_json,
      authenticator_data,
      signature,
      ...(credential_pk === undefined ? {} : { credential_pk }),
      ...(key_signature === undefined ? {} : { key_signature }),
    },
  };
}
