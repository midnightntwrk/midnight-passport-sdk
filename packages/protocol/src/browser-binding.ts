import { p256 } from '@noble/curves/nist.js';
import { equalBytes } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { fromBase64url, toBase64url } from './base64url.js';
import { decodeGrantProof, decodeGrantRequest } from './grant-request.js';
import type {
  BindingReader,
  GrantProof,
  GrantRequest,
  GrantRequestError,
} from './grant-request.js';
import { readJsonParam } from './members.js';

export interface BrowserBinding {
  /** On the `client_id` origin, with no fragment. The return leg compares it by exact string. */
  readonly redirect_uri: string;
  /** Base64url, 128 bits of entropy or more. Echoed verbatim. */
  readonly state: string;
}

export type BrowserGrantRequest = GrantRequest<BrowserBinding>;

export type BrowserGrantCheck =
  | {
      readonly ok: true;
      readonly request: BrowserGrantRequest;
      readonly digest: Uint8Array;
      /** The `rp_id_hash` that the r1 grant commits. */
      readonly rpIdHash: Uint8Array;
    }
  | { readonly ok: false; readonly error: GrantRequestError };

export interface WebAuthnAssertion {
  readonly clientDataJSON: Uint8Array;
  readonly authenticatorData: Uint8Array;
  /** ASN.1 DER, as the authenticator returns it. */
  readonly signature: Uint8Array;
}

// The RFC 6454 serialization: lowercase ASCII host, no path, and no default port.
const ORIGIN =
  /^(?:https:\/\/((?:[a-z0-9-]+\.)*[a-z0-9-]+)|http:\/\/(localhost))(?::([1-9]\d{0,4}))?$/;
const STATE = /^[A-Za-z0-9_-]{22,512}$/;
const PRINTABLE = /^[!-~]+$/;
// UP and UV set, BS only with BE, and no attested data, extension data or reserved bit.
const FLAGS: ReadonlySet<number | undefined> = new Set([0x05, 0x0d, 0x1d]);

/** The host of a browser `client_id`, or `undefined` when it is not a normalized web origin. */
function originHost(clientId: string): string | undefined {
  const match = ORIGIN.exec(clientId);
  const port = match?.[3];
  const defaultPort = clientId.startsWith('https:') ? '443' : '80';
  if (port !== undefined && (Number(port) > 65535 || port === defaultPort)) return undefined;
  return match?.[1] ?? match?.[2];
}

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

/** `undefined` unless the fragment holds `request` and `proof` once each. Other parameters are ignored. */
export function readGrantFragment(
  fragment: string,
): { readonly request: string; readonly proof: string } | undefined {
  const found = new Map<string, string[]>();
  for (const part of fragment.replace(/^#/, '').split('&')) {
    const at = part.indexOf('=');
    const name = at < 0 ? part : part.slice(0, at);
    found.set(name, [...(found.get(name) ?? []), part.slice(at + 1)]);
  }
  const [request, ...moreRequests] = found.get('request') ?? [];
  const [proof, ...moreProofs] = found.get('proof') ?? [];
  if (request === undefined || proof === undefined || moreRequests.length + moreProofs.length > 0) {
    return undefined;
  }
  return { request, proof };
}

/** The proof from an assertion made with `grantRequestDigest(request)` as the challenge. */
export function webauthnGrantProof(assertion: WebAuthnAssertion): GrantProof {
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

/**
 * Checks the request and the possession proof that binds the grantee key to the dApp origin. Only
 * a p256 grantee is supported. The caller still checks `aud`, the time window, `nonce` replay,
 * `chain`, and the account.
 */
export function verifyBrowserGrantRequest(request: string, proof: string): BrowserGrantCheck {
  const fail = (error: GrantRequestError) => ({ ok: false, error }) as const;
  const decoded = decodeGrantRequest(request, browserBinding);
  if (!decoded.ok) return decoded;
  const read = decodeGrantProof(proof);
  if (!read.ok) return read;
  const { request: grant, digest } = decoded;
  if (read.proof.type !== 'webauthn') return fail('invalid_proof');
  if (grant.grantee.scheme !== 'ecdsa_secp256r1_webauthn') return fail('unsupported_scheme');
  const { client_data_json, authenticator_data, signature, credential_pk, key_signature } =
    read.proof;
  // A p256 grantee makes the assertion itself, so it has no companion key and no key signature.
  if (credential_pk !== undefined || key_signature !== undefined) return fail('invalid_request');
  const key = p256Key(grant.grantee.pk);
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
  return { ok: true, request: grant, digest, rpIdHash };
}
