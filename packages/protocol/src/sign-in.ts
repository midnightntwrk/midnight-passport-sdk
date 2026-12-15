import { ascii } from './base64url.js';
import { DOMAIN_TAGS } from './domain-tags.js';
import { midnightChainId } from './network.js';
import { checkProtocolVersion, type ProtocolVersion } from './version.js';

// The lib is ES2022 only. Node and every browser in a secure context give Web Crypto as a global.
declare const crypto: {
  readonly subtle: { digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer> };
};

// Every supported runtime has `URL.parse`.
const { URL } = globalThis as typeof globalThis & {
  URL: {
    parse(url: string): {
      readonly host: string;
      readonly origin: string;
      readonly username: string;
      readonly password: string;
    } | null;
  };
};

export interface SignInMessage {
  /** The dApp host, with its port if the origin has one. */
  readonly domain: string;
  /** The account contract address, 64 lowercase hex. */
  readonly account: string;
  readonly uri: string;
  /** A canonical Midnight CAIP-2 ID. */
  readonly chainId: string;
  /** 22 or more alphanumeric characters, so 128 bits or more. */
  readonly nonce: string;
  /** `YYYY-MM-DDTHH:MM:SSZ`, with optional milliseconds. */
  readonly issuedAt: string;
  readonly expirationTime: string;
}

/** The sign-in as it travels. `name` is not signed: the check proves that it points to the account. */
export interface SignIn {
  readonly version: ProtocolVersion;
  readonly message: string;
  readonly name: string;
}

export interface SignInExpectation {
  /** The dApp's own origin, for example `https://dapp.example`. */
  readonly origin: string;
  readonly chainId: string;
  /** Milliseconds since the epoch. */
  readonly now: number;
  /** How far `Issued At` may be from `now`, in milliseconds. */
  readonly toleranceMs: number;
}

/** The `Names` seam of `core` fits this. */
export interface NameLookup {
  resolve(name: string): Promise<string>;
}

export type SignInRefusal =
  'version' | 'malformed' | 'chain' | 'domain' | 'uri' | 'issued-at' | 'expired' | 'name';

export type SignInCheck =
  | {
      readonly ok: true;
      readonly account: string;
      readonly name: string;
      readonly nonce: string;
      readonly digest: Uint8Array;
    }
  | { readonly ok: false; readonly reason: SignInRefusal };

const HEAD = ' wants you to sign in with your Midnight account:';
// `.` stops at CR and LF and `$` only at the end, so no line can be added, split, or moved.
const LAYOUT =
  /^(.*) wants you to sign in with your Midnight account:\n(.*)\n\nURI: (.*)\nVersion: 1\nChain ID: (.*)\nNonce: (.*)\nIssued At: (.*)\nExpiration Time: (.*)$/;
const PRINTABLE = /^[!-~]+$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function timeOf(text: string): number | undefined {
  const ms = TIME.test(text) ? Date.parse(text) : NaN;
  // Date.parse rolls a day such as 02-30 over to the next month; the round trip refuses it.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== text.slice(0, 19)) {
    return undefined;
  }
  return ms;
}

/** Throws `RangeError` on a field that the sign-in layout does not allow. */
export function formatSignInMessage(message: SignInMessage): string {
  const { domain, account, uri, chainId, nonce, issuedAt, expirationTime } = message;
  const fail = (field: string): never => {
    throw new RangeError(`The sign-in ${field} is not valid.`);
  };
  if (!PRINTABLE.test(domain) || URL.parse(`https://${domain}`)?.host !== domain) fail('domain');
  if (!/^[0-9a-f]{64}$/.test(account)) fail('account');
  const url = PRINTABLE.test(uri) ? URL.parse(uri) : null;
  if (url?.username !== '' || url.password !== '') fail('URI');
  midnightChainId(chainId, { allowUnregistered: true });
  if (!/^[A-Za-z0-9]{22,}$/.test(nonce)) fail('nonce');
  const issued = timeOf(issuedAt) ?? fail('issued-at time');
  const expires = timeOf(expirationTime) ?? fail('expiration time');
  if (expires <= issued) fail('expiration time');
  return [
    `${domain}${HEAD}`,
    account,
    '',
    `URI: ${uri}`,
    'Version: 1',
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expirationTime}`,
  ].join('\n');
}

function parseSignInMessage(text: string): SignInMessage | undefined {
  const match = LAYOUT.exec(text);
  if (match === null) return undefined;
  const [
    ,
    domain = '',
    account = '',
    uri = '',
    chainId = '',
    nonce = '',
    issuedAt = '',
    expires = '',
  ] = match;
  const message = { domain, account, uri, chainId, nonce, issuedAt, expirationTime: expires };
  try {
    formatSignInMessage(message);
    return message;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

const sha256 = async (data: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data));

/** The 32 bytes that the signer signs. Throws `RangeError` as `formatSignInMessage` does. */
export async function signInDigest(message: SignInMessage): Promise<Uint8Array> {
  const inner = await sha256(ascii(formatSignInMessage(message)));
  const outer = new Uint8Array(96);
  outer.set(ascii(DOMAIN_TAGS.signIn));
  outer.set(inner, 64);
  return sha256(outer);
}

/**
 * Does not check the signature or the nonce: the caller checks the signature over `digest`
 * against a key of `account`, and that the nonce is unused. Rejects as `names.resolve` does.
 */
export async function checkSignIn(
  signIn: SignIn,
  expected: SignInExpectation,
  names: NameLookup,
): Promise<SignInCheck> {
  const origin = URL.parse(expected.origin);
  if (origin?.origin !== expected.origin) {
    throw new RangeError('expected.origin must be an origin, for example https://dapp.example.');
  }
  // A NaN would make every time comparison false, so a stale sign-in would pass.
  if (
    !Number.isFinite(expected.now) ||
    !Number.isFinite(expected.toleranceMs) ||
    expected.toleranceMs < 0
  ) {
    throw new RangeError('expected.now and expected.toleranceMs must be finite numbers.');
  }
  const refuse = (reason: SignInRefusal): SignInCheck => ({ ok: false, reason });
  const version = checkProtocolVersion(signIn.version);
  if (!version.ok) return refuse('version');
  const message = parseSignInMessage(signIn.message);
  if (message === undefined) return refuse('malformed');
  if (message.chainId !== expected.chainId) return refuse('chain');
  if (message.domain !== origin.host) return refuse('domain');
  if (URL.parse(message.uri)?.origin !== expected.origin) return refuse('uri');
  const issued = Date.parse(message.issuedAt);
  if (Math.abs(expected.now - issued) > expected.toleranceMs) return refuse('issued-at');
  if (expected.now >= Date.parse(message.expirationTime)) return refuse('expired');
  if ((await names.resolve(signIn.name)) !== message.account) return refuse('name');
  return {
    ok: true,
    account: message.account,
    name: signIn.name,
    nonce: message.nonce,
    digest: await signInDigest(message),
  };
}
