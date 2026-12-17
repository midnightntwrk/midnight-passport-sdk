// The package compiles with no platform types. Every supported runtime has `URL.parse`.
export const host = globalThis as typeof globalThis & {
  URL: {
    parse(url: string): {
      readonly origin: string;
      readonly protocol: string;
      readonly hostname: string;
      readonly username: string;
      readonly password: string;
    } | null;
  };
};

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// The parser drops whitespace and gives an empty query for a bare `?` or `#`,
// so the raw text is checked too.
const RAW_REFUSED = /[\s?#]/;

// Each pair is the secure scheme and the scheme that only a loopback host may use.
const SCHEMES: Readonly<
  Record<'http' | 'socket' | 'either', readonly (readonly [string, string])[]>
> = {
  http: [['https:', 'http:']],
  socket: [['wss:', 'ws:']],
  either: [
    ['https:', 'http:'],
    ['wss:', 'ws:'],
  ],
};

/**
 * Throws `TypeError` unless `url` is `https:`, or `http:` on a loopback host
 * (`wss:` and `ws:` for a socket, any of the four for `either`), with no user
 * info, query, or fragment. The error text names `name` only, because a
 * refused URL can hold a key.
 */
export function checkServiceUrl(
  name: string,
  url: string,
  kind: 'http' | 'socket' | 'either' = 'http',
): string {
  const schemes = SCHEMES[kind];
  const parsed = RAW_REFUSED.test(url) ? null : host.URL.parse(url);
  if (
    parsed &&
    schemes.some(
      ([secure, local]) =>
        parsed.protocol === secure || (parsed.protocol === local && LOOPBACK.has(parsed.hostname)),
    ) &&
    !parsed.username &&
    !parsed.password
  ) {
    return url;
  }
  const secure = schemes.map(([scheme]) => scheme).join(' or ');
  const local = schemes.map(([, scheme]) => scheme).join(' or ');
  throw new TypeError(
    `${name} must be ${secure}, or ${local} on a loopback host, with no user info, query, or fragment.`,
  );
}
