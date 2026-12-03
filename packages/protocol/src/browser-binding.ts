import { p256 } from '@noble/curves/nist.js';
import { equalBytes } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { fromBase64url, toBase64url } from './base64url.js';
import { decodeGrantProof, decodeGrantRequest, jsonParam } from './grant-request.js';
import type {
  BindingReader,
  GrantProof,
  GrantRequest,
  GrantRequestError,
} from './grant-request.js';
import { readRequestedGrants, requestedGrantsJson } from './grant-scope.js';
import type { RequestedGrant } from './grant-scope.js';
import { decodeGrantResponse, encodeGrantResponse } from './grant-response.js';
import type { GrantResponse } from './grant-response.js';
import { originHost, readJsonParam } from './members.js';
import { PROTOCOL_VERSION } from './version.js';

export interface BrowserBinding {
  /** On the `client_id` origin, with no fragment. The return leg compares it by exact string. */
  readonly redirect_uri: string;
  /** Base64url, 128 bits of entropy or more. Echoed verbatim. */
  readonly state: string;
}

export type BrowserGrantRequest = GrantRequest<BrowserBinding>;

export interface WebAuthnAssertion {
  readonly clientDataJSON: Uint8Array;
  readonly authenticatorData: Uint8Array;
  /** ASN.1 DER, as the authenticator returns it. */
  readonly signature: Uint8Array;
}

const STATE = /^[A-Za-z0-9_-]{22,512}$/;
const PRINTABLE = /^[!-~]+$/;
// UP and UV set, BS only with BE, and no attested data, extension data or reserved bit.
const FLAGS: ReadonlySet<number | undefined> = new Set([0x05, 0x0d, 0x1d]);

const browserBinding: BindingReader<BrowserBinding> = {
  members: ['redirect_uri', 'state'],
  read: ({ client_id, redirect_uri, state }) => {
    if (
      typeof client_id !== 'string' ||
      originHost(client_id) === undefined ||
      typeof redirect_uri !== 'string' ||
      !redirect_uri.startsWith(`${client_id}/`) ||
      !PRINTABLE.test(redirect_uri) ||
      redirect_uri.includes('#') ||
      typeof state !== 'string' ||
      !STATE.test(state)
    ) {
      return 'invalid_request';
    }
    return { redirect_uri, state };
  },
};

/** The authorizer page with both parameters in the fragment, never in the query. */
export function grantRequestUrl(authorizer: string, request: string, proof: string): string {
  return `${authorizer}/grant#request=${request}&proof=${proof}`;
}

/** Each name of `names` that the fragment holds once. A repeated name is `undefined`. */
function fragmentParams(
  fragment: string,
  names: readonly string[],
): Map<string, string> | undefined {
  const found = new Map<string, string>();
  for (const part of fragment.replace(/^#/, '').split('&')) {
    const at = part.indexOf('=');
    const name = at < 0 ? part : part.slice(0, at);
    if (!names.includes(name)) continue;
    if (found.has(name)) return undefined;
    found.set(name, part.slice(at + 1));
  }
  return found;
}

/** `undefined` unless the fragment holds `request` and `proof` once each. Other parameters are ignored. */
export function readGrantFragment(
  fragment: string,
): { readonly request: string; readonly proof: string } | undefined {
  const found = fragmentParams(fragment, ['request', 'proof']);
  const request = found?.get('request');
  const proof = found?.get('proof');
  return request === undefined || proof === undefined ? undefined : { request, proof };
}

/** The browser return leg for one grant. Only the chain record gives it authority. */
export type BrowserGrantResponse = {
  /** Echoed verbatim. */
  readonly state: string;
  /** The authorizer origin. */
  readonly iss: string;
} & (
  | {
      readonly result: 'granted';
      readonly chain: string;
      readonly account: string;
      readonly grant_id: string;
      readonly scope_salt: string;
      /** The approved scope. It equals or narrows the request. */
      readonly grant: RequestedGrant;
    }
  | {
      readonly result: 'denied' | 'error';
      /** A MIP error code, such as `access_denied`. */
      readonly error: string;
    }
);

/** The `redirect_uri` with the answer in the fragment, in the `encodeGrantResponse` form. */
export function grantResponseUrl(redirectUri: string, response: BrowserGrantResponse): string {
  const common = { v: PROTOCOL_VERSION, state: response.state, iss: response.iss };
  const full: GrantResponse =
    response.result === 'granted'
      ? {
          ...common,
          result: response.result,
          chain: response.chain,
          account: response.account,
          records: [
            {
              grant_id: response.grant_id,
              scope_salt: response.scope_salt,
              scope: jsonParam(requestedGrantsJson([response.grant])[0] ?? {}),
            },
          ],
        }
      : { ...common, result: response.result, error: response.error };
  return `${redirectUri}#${encodeGrantResponse(full)}`;
}

/**
 * `undefined` unless `decodeGrantResponse` reads the fragment, with `state` and `iss`, and a grant
 * has one record whose scope reads. It checks the form only.
 */
export function readGrantResponse(fragment: string): BrowserGrantResponse | undefined {
  const decoded = decodeGrantResponse(fragment);
  if (!decoded.ok) return undefined;
  const { response } = decoded;
  const { state, iss } = response;
  if (state === undefined || iss === undefined) return undefined;
  if (!('records' in response)) {
    return { state, iss, result: response.result, error: response.error };
  }
  const [record, ...more] = response.records;
  if (response.result !== 'granted' || record === undefined || more.length > 0) return undefined;
  const object = readJsonParam(record.scope);
  const grants = object === undefined ? undefined : readRequestedGrants([object]);
  const grant = typeof grants === 'object' ? grants[0] : undefined;
  if (grant === undefined) return undefined;
  return {
    state,
    iss,
    result: response.result,
    chain: response.chain,
    account: response.account,
    grant_id: record.grant_id,
    scope_salt: record.scope_salt,
    grant,
  };
}

/** The proof from an assertion made with `grantRequestDigest(request)` as the challenge. */
export function webauthnGrantProof(
  assertion: WebAuthnAssertion,
): Extract<GrantProof, { readonly type: 'webauthn' }> {
  return {
    type: 'webauthn',
    client_data_json: toBase64url(assertion.clientDataJSON),
    authenticator_data: toBase64url(assertion.authenticatorData),
    signature: toBase64url(assertion.signature),
  };
}

/** SEC 1 uncompressed from the wire form, or `undefined` when the key is not a valid P-256 point. */
function p256Key(pk: string): Uint8Array | undefined {
  const wire = hexToBytes(pk);
  const key = concatBytes(Uint8Array.of(4), wire.slice(0, 32).reverse(), wire.slice(32).reverse());
  return p256.utils.isValidPublicKey(key, false) ? key : undefined;
}

/** A software grantee's key still owes a signature over `digest`: core checks it. */
export type BrowserOriginCheck =
  | {
      readonly ok: true;
      readonly request: BrowserGrantRequest;
      readonly digest: Uint8Array;
      /** The `rp_id_hash` that an r1 grant commits. */
      readonly rpIdHash: Uint8Array;
      /** 96 bytes. Present for a `schnorr_jubjub` grantee only. */
      readonly keySignature?: Uint8Array;
    }
  | { readonly ok: false; readonly error: GrantRequestError };

const KEY_SIGNATURE = /^[0-9a-f]{192}$/;

/**
 * Checks the request and the WebAuthn assertion that binds the grantee key to the dApp origin. A
 * p256 grantee makes the assertion itself. A JubJub grantee has a companion passkey on the dApp
 * origin, and its own signature is left to the caller. A k256 grantee is `unsupported_scheme`.
 */
export function verifyBrowserOriginProof(request: string, proof: string): BrowserOriginCheck {
  const fail = (error: GrantRequestError) => ({ ok: false, error }) as const;
  const decoded = decodeGrantRequest(request, browserBinding);
  if (!decoded.ok) return decoded;
  const read = decodeGrantProof(proof);
  if (!read.ok) return read;
  const { request: grant, digest } = decoded;
  if (read.proof.type !== 'webauthn') return fail('invalid_proof');
  const { client_data_json, authenticator_data, signature, credential_pk, key_signature } =
    read.proof;
  const { scheme } = grant.grantee;
  if (scheme === 'ecdsa_secp256k1_sha256') {
    return fail('unsupported_scheme');
  }
  const software = scheme === 'schnorr_jubjub';
  if (
    software
      ? credential_pk === undefined ||
        key_signature === undefined ||
        !KEY_SIGNATURE.test(key_signature)
      : credential_pk !== undefined || key_signature !== undefined
  ) {
    return fail('invalid_request');
  }
  const key = p256Key(software ? (credential_pk ?? '') : grant.grantee.pk);
  const clientData = fromBase64url(client_data_json);
  const authData = fromBase64url(authenticator_data);
  const der = fromBase64url(signature);
  if (
    key === undefined ||
    clientData === undefined ||
    authData?.length !== 37 ||
    der === undefined
  ) {
    return fail('invalid_proof');
  }
  const message = concatBytes(authData, sha256(clientData));
  // The account contract takes both S forms, so this check does too.
  if (!p256.verify(der, message, key, { format: 'der', lowS: false })) return fail('invalid_proof');
  const client = readJsonParam(client_data_json);
  const host = originHost(grant.client_id) ?? '';
  const rpIdHash = sha256(Uint8Array.from(host, (char) => char.charCodeAt(0)));
  if (
    client?.type !== 'webauthn.get' ||
    client.challenge !== toBase64url(digest) ||
    !FLAGS.has(authData[32]) ||
    !equalBytes(authData.subarray(0, 32), rpIdHash)
  ) {
    return fail('invalid_proof');
  }
  if (client.origin !== grant.client_id) return fail('origin_mismatch');
  const checked = { ok: true, request: grant, digest, rpIdHash } as const;
  return key_signature === undefined
    ? checked
    : { ...checked, keySignature: hexToBytes(key_signature) };
}
