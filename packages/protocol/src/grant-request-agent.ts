import { isBase64url } from './base64url.js';
import type { BindingReader, GrantRequest } from './grant-request.js';
import { isMembers, isUint } from './members.js';

/** The longest span from `iat` to `exp` of a grant request, in seconds. */
export const GRANT_REQUEST_MAX_LIFETIME_SECONDS = 600;

/** The agent profile adds no member. Its `client_id` is the label and its key is JubJub. */
export type AgentGrantRequest = GrantRequest<object>;

const AGENT_CLIENT_ID = [
  /^rdns:(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*$/,
  /^mais:[a-z0-9._~-]{1,128}$/,
  /^self:[a-z0-9_-]{1,64}$/,
];

/** True for a `client_id` in a non-browser form. A web origin is false. */
export function isAgentClientId(clientId: string): boolean {
  return AGENT_CLIENT_ID.some((form) => form.test(clientId));
}

/**
 * Refuses `redirect_uri` and `state`, a web origin, a span over the limit, and a key that is not
 * JubJub. The caller still checks the window at its own clock and the self-signature.
 */
export const agentBinding: BindingReader<object> = {
  members: [],
  read: ({ client_id, grantee, iat, exp }) => {
    if (
      typeof client_id !== 'string' ||
      !isAgentClientId(client_id) ||
      !isUint(iat) ||
      !isUint(exp) ||
      exp < iat ||
      exp - iat > GRANT_REQUEST_MAX_LIFETIME_SECONDS
    ) {
      return 'invalid_request';
    }
    return isMembers(grantee) && grantee.scheme === 'schnorr_jubjub' ? {} : 'unsupported_scheme';
  },
};

const LINK_PREFIX = 'midnight-passport:grant?';
const isParam = (value: string): boolean => value.length > 0 && isBase64url(value);

/**
 * The text that a QR code or a link carries. It is not an https URL, so no browser navigates it
 * to the authorizer: a navigated request gets the browser binding, which refuses an agent.
 * Throws `RangeError` unless both values are base64url with no padding.
 */
export function agentGrantLink(request: string, proof: string): string {
  if (!isParam(request) || !isParam(proof)) {
    throw new RangeError('request and proof must be base64url with no padding.');
  }
  return `${LINK_PREFIX}request=${request}&proof=${proof}`;
}

/** The two strings exactly as written, or `undefined` for any other text. */
export function parseAgentGrantLink(
  link: string,
): { readonly request: string; readonly proof: string } | undefined {
  if (!link.startsWith(LINK_PREFIX)) return undefined;
  const params = link.slice(LINK_PREFIX.length).split('&');
  if (params.length !== 2) return undefined;
  const values = new Map<string, string>();
  for (const param of params) {
    const equals = param.indexOf('=');
    const name = param.slice(0, equals);
    const value = param.slice(equals + 1);
    if (equals < 0 || values.has(name) || !isParam(value)) return undefined;
    values.set(name, value);
  }
  const request = values.get('request');
  const proof = values.get('proof');
  return request === undefined || proof === undefined ? undefined : { request, proof };
}
