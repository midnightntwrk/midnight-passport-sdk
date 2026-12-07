import { isBase64url } from './base64url.js';
import { jsonParam } from './grant-request.js';
import { readRequestedGrants, requestedGrantsJson } from './grant-scope.js';
import type { RequestedGrant } from './grant-scope.js';
import { isAgentClientId, isHex32, originHost, readJsonParam } from './members.js';
import { midnightChainId } from './network.js';
import { checkProtocolVersion, PROTOCOL_VERSION } from './version.js';
import type { ProtocolVersion } from './version.js';

/** One issued record, in the order of the request's `grants`. */
export interface GrantResponseRecord {
  readonly grant_id: string;
  readonly scope_salt: string;
  /** The approved plaintext scope, `base64url(JSON)`. Not signed: check it against the chain. */
  readonly scope: string;
}

interface ResponseCommon {
  readonly v: ProtocolVersion;
  /** Browser binding only. */
  readonly state?: string;
  /** Browser binding only. */
  readonly iss?: string;
}

export type GrantResponse =
  | (ResponseCommon & {
      readonly result: 'granted' | 'pending';
      readonly chain: string;
      readonly account: string;
      /** Non-browser binding only: the label the owner approved. It feeds the grant id. */
      readonly client_id?: string;
      readonly records: readonly GrantResponseRecord[];
      readonly tx?: string;
      /** GrantViewSeal, base64url. Granted with `read` only. */
      readonly view?: string;
    })
  | (ResponseCommon & {
      readonly result: 'denied' | 'error';
      readonly error: string;
      readonly error_description?: string;
    });

export type GrantResponseDecode =
  | { readonly ok: true; readonly response: GrantResponse }
  | { readonly ok: false; readonly error: 'invalid_response' | 'unsupported_version' };

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const COMMON = ['v', 'state', 'iss', 'result'];
const GRANTED = ['chain', 'account', 'client_id', 'tx', 'view'];
const RECORD = ['grant_id', 'scope_salt', 'scope'];
const ERROR = ['error', 'error_description'];
const RESULTS = ['granted', 'pending', 'denied', 'error'];
const ERROR_CODE = /^[a-z_]{1,64}$/;
const TX = /^[0-9a-f]{1,256}$/;

/**
 * The form-encoded parameter set: the browser fragment with no `#`, or the agent channel text. The
 * record parameters repeat once per record, in request order.
 */
export function encodeGrantResponse(response: GrantResponse): string {
  const { major, minor } = response.v;
  const pairs: [string, string][] = [['v', `${String(major)}.${String(minor)}`]];
  if (response.state !== undefined) pairs.push(['state', response.state]);
  if (response.iss !== undefined) pairs.push(['iss', response.iss]);
  pairs.push(['result', response.result]);
  if ('records' in response) {
    pairs.push(['chain', response.chain], ['account', response.account]);
    if (response.client_id !== undefined) pairs.push(['client_id', response.client_id]);
    for (const record of response.records) {
      pairs.push(
        ['grant_id', record.grant_id],
        ['scope_salt', record.scope_salt],
        ['scope', record.scope],
      );
    }
    if (response.tx !== undefined) pairs.push(['tx', response.tx]);
    if (response.view !== undefined) pairs.push(['view', response.view]);
  } else {
    pairs.push(['error', response.error]);
    if (response.error_description !== undefined) {
      pairs.push(['error_description', response.error_description]);
    }
  }
  return pairs.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&');
}

/**
 * Reads `v` first. Another major or a newer minor is unsupported.
 * The caller still checks `state`, `iss`,
 * and each record against the chain.
 */
export function decodeGrantResponse(params: string): GrantResponseDecode {
  const invalid = { ok: false, error: 'invalid_response' } as const;
  const found = new Map<string, string[]>();
  for (const part of params.replace(/^#/, '').split('&')) {
    const at = part.indexOf('=');
    if (at < 1) return invalid;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(at + 1));
    } catch {
      return invalid;
    }
    const name = part.slice(0, at);
    found.set(name, [...(found.get(name) ?? []), value]);
  }
  const versionText = found.get('v');
  const match = versionText?.length === 1 ? VERSION.exec(versionText[0] ?? '') : null;
  if (match === null) return invalid;
  const v = { major: Number(match[1]), minor: Number(match[2]) };
  const version = checkProtocolVersion(v);
  if (!version.ok) return { ok: false, error: 'unsupported_version' };
  const one = (name: string): string | undefined => found.get(name)?.[0];
  const result = one('result');
  const granted = result === 'granted' || result === 'pending';
  const allowed = [...COMMON, ...(granted ? [...GRANTED, ...RECORD] : ERROR)];
  const known =
    result !== undefined &&
    RESULTS.includes(result) &&
    [...found].every(
      ([name, values]) => allowed.includes(name) && (RECORD.includes(name) || values.length === 1),
    );
  if (!known) return invalid;

  const state = one('state');
  const iss = one('iss');
  if (
    (state !== undefined && !/^[A-Za-z0-9_-]{22,512}$/.test(state)) ||
    (iss !== undefined && originHost(iss) === undefined)
  ) {
    return invalid;
  }
  const common = {
    v,
    ...(state === undefined ? {} : { state }),
    ...(iss === undefined ? {} : { iss }),
  };
  if (result === 'denied' || result === 'error') {
    const error = one('error');
    const description = one('error_description');
    if (error === undefined || !ERROR_CODE.test(error)) return invalid;
    if (description !== undefined && !/^[\x20-\x7e]*$/.test(description)) return invalid;
    const tail = description === undefined ? {} : { error_description: description };
    return { ok: true, response: { ...common, result, error, ...tail } };
  }
  if (!granted) return invalid;
  const chain = one('chain');
  const account = one('account');
  const clientId = one('client_id');
  const tx = one('tx');
  const view = one('view');
  let canonical = false;
  try {
    canonical = midnightChainId(chain ?? '', { allowUnregistered: true }).caip2Id === chain;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  const ids = found.get('grant_id') ?? [];
  const salts = found.get('scope_salt') ?? [];
  const scopes = found.get('scope') ?? [];
  if (
    chain === undefined ||
    !canonical ||
    !isHex32(account) ||
    (clientId !== undefined && !isAgentClientId(clientId)) ||
    ids.length === 0 ||
    salts.length !== ids.length ||
    scopes.length !== ids.length ||
    !ids.every(isHex32) ||
    !salts.every(isHex32) ||
    !scopes.every((scope) => readJsonParam(scope) !== undefined) ||
    (tx !== undefined && !TX.test(tx)) ||
    (view !== undefined && (result !== 'granted' || view.length === 0 || !isBase64url(view)))
  ) {
    return invalid;
  }
  const records = ids.map((grant_id, i) => ({
    grant_id,
    scope_salt: salts[i] ?? '',
    scope: scopes[i] ?? '',
  }));
  return {
    ok: true,
    response: {
      ...common,
      result,
      chain,
      account,
      ...(clientId === undefined ? {} : { client_id: clientId }),
      records,
      ...(tx === undefined ? {} : { tx }),
      ...(view === undefined ? {} : { view }),
    },
  };
}

/** One issued grant with its scope read. */
export interface OneGrant {
  readonly result: 'granted';
  readonly chain: string;
  readonly account: string;
  readonly grant_id: string;
  readonly scope_salt: string;
  /** The approved scope. It equals or narrows the request. */
  readonly grant: RequestedGrant;
}

export interface GrantDenial {
  readonly result: 'denied' | 'error';
  /** A MIP error code, such as `access_denied`. */
  readonly error: string;
}

export function encodeOneGrant(
  answer: OneGrant | GrantDenial,
  binding: { readonly state: string; readonly iss: string } | { readonly client_id?: string },
): string {
  const common = { v: PROTOCOL_VERSION, ...binding };
  if (answer.result !== 'granted') {
    return encodeGrantResponse({ ...common, result: answer.result, error: answer.error });
  }
  const { chain, account, grant_id, scope_salt } = answer;
  const [scope] = requestedGrantsJson([answer.grant]);
  return encodeGrantResponse({
    ...common,
    result: 'granted',
    chain,
    account,
    records: [{ grant_id, scope_salt, scope: jsonParam(scope ?? {}) }],
  });
}

/** Reject pending answers and any grant without exactly one readable record. */
export function readOneGrant(response: GrantResponse): OneGrant | GrantDenial | undefined {
  if (!('records' in response)) return { result: response.result, error: response.error };
  const { result, chain, account, records } = response;
  const [record] = records;
  if (result !== 'granted' || records.length !== 1 || !record) return undefined;
  const object = readJsonParam(record.scope);
  const grants = object === undefined ? undefined : readRequestedGrants([object]);
  const grant = typeof grants === 'object' ? grants[0] : undefined;
  if (!grant) return undefined;
  return {
    result,
    chain,
    account,
    grant_id: record.grant_id,
    scope_salt: record.scope_salt,
    grant,
  };
}
