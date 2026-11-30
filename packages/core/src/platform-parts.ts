import { CancelledError, NetworkError } from './seams/errors.js';
import type { HttpRequest, HttpResponse, PlatformLock } from './seams/platform.js';

interface FetchResponse {
  readonly status: number;
  readonly headers: { forEach(each: (value: string, name: string) => void): void };
  arrayBuffer(): Promise<ArrayBuffer>;
}

// The package compiles with no platform types. Node.js and every supported browser have these.
const host = globalThis as typeof globalThis & {
  URL: {
    parse(url: string): {
      readonly protocol: string;
      readonly username: string;
      readonly password: string;
    } | null;
  };
  Headers: new (init?: Readonly<Record<string, string>>) => object;
  AbortController: new () => { readonly signal: object; abort(): void };
  fetch(url: object, init: object): Promise<FetchResponse>;
  crypto: { getRandomValues(bytes: Uint8Array): Uint8Array };
};

// The messages leave out the URL and the header values, because they can hold a token.
function requestInit(request: HttpRequest, signal: object): [object, object] {
  const url = host.URL.parse(request.url);
  if (url === null) throw new TypeError('The request URL is not valid.');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('The request URL is not HTTP or HTTPS.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('The request URL has a user name or a password.');
  }
  let headers: object;
  try {
    headers = new host.Headers(request.headers);
  } catch {
    // The native message can name a header or its value, so it is not kept.
    throw new TypeError('A request header is not valid.');
  }
  if (request.method === 'GET' && request.body !== undefined) {
    throw new TypeError('A GET request cannot have a body.');
  }
  const body =
    request.body === undefined || typeof request.body === 'string'
      ? request.body
      : new Uint8Array(request.body);
  // A redirect rejects, so the headers never go to another origin. No cookie or referrer goes out.
  return [
    url,
    {
      method: request.method,
      headers,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
      ...(body === undefined ? {} : { body }),
    },
  ];
}

/** `Platform.http` over the global `fetch`. A redirect rejects with `NetworkError`. */
export async function fetchHttp(request: HttpRequest): Promise<HttpResponse> {
  const controller = new host.AbortController();
  const [url, init] = requestInit(request, controller.signal);
  const { signal } = request;
  if (signal?.aborted) throw new CancelledError('caller');
  const onAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const response = await host.fetch(url, init);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name] = value;
    });
    return {
      status: response.status,
      headers,
      body: new Uint8Array(await response.arrayBuffer()),
    };
  } catch {
    // The upstream error names the host, so it is not kept.
    throw signal?.aborted ? new CancelledError('caller') : new NetworkError();
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

// The quota of one `getRandomValues` call.
const RANDOM_CHUNK = 65_536;

/** `Platform.randomBytes` over the global `crypto`. */
export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let at = 0; at < length; at += RANDOM_CHUNK) {
    host.crypto.getRandomValues(bytes.subarray(at, at + RANDOM_CHUNK));
  }
  return bytes;
}

/** Runs `load` once, and again after a failure. */
export function loadOnce(load: () => Promise<void>): () => Promise<void> {
  let loading: Promise<void> | undefined;
  return () => {
    if (!loading) {
      loading = load();
      loading.catch(() => {
        loading = undefined;
      });
    }
    return loading;
  };
}

/** A `Platform.lock` for the callers of one process. */
export function processLock(): PlatformLock {
  const tails = new Map<string, Promise<void>>();
  return <A>(name: string, fn: () => Promise<A>): Promise<A> => {
    const run = (tails.get(name) ?? Promise.resolve()).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(name, tail);
    // The caller gets `run`. This only stops the map from growing with each name.
    void tail.then(() => {
      if (tails.get(name) === tail) tails.delete(name);
    });
    return run;
  };
}
