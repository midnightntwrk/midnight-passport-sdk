import {
  CancelledError,
  NodeRefusedError,
  nodeRefusal,
  type AbortSignalLike,
  type PaidTransaction,
  type Platform,
} from '@midnight-ntwrk/mn-passport-core';
import { extrinsicHex, type CallIndex } from './extrinsic.js';
import { clearTimer, setTimer } from './host.js';
import { field, json, send } from './request.js';

/** The members of a WebSocket that the node client uses. */
export interface NodeSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
}

export type NodeSocketConstructor = new (url: string) => NodeSocket;

// A JSON-RPC value comes from the network, so callers check its shape.
export type RpcAnswer =
  | { readonly kind: 'result'; readonly result: unknown }
  | { readonly kind: 'error'; readonly error: unknown }
  // A gateway in front of the node refused the request, so no node saw it.
  | { readonly kind: 'gateway' }
  | { readonly kind: 'failed' };

export interface NodeClient {
  /** An abort rejects with `CancelledError`. Every other failure is `failed`. */
  call(
    method: string,
    params: readonly string[],
    signal: AbortSignalLike | undefined,
  ): Promise<RpcAnswer>;
}

const FAILED: RpcAnswer = { kind: 'failed' };
const GATEWAY: RpcAnswer = { kind: 'gateway' };

/** With `Socket`, each call opens a socket to `url`, reads the answer with its id, and closes. */
export function createNodeClient(
  platform: Platform,
  url: string,
  timeoutMs: number,
  Socket?: NodeSocketConstructor,
): NodeClient {
  let id = 0;
  return {
    async call(method, params, signal) {
      const request = { jsonrpc: '2.0', id: ++id, method, params };
      if (Socket) {
        const body = await overSocket(Socket, url, request, signal, timeoutMs);
        // A socket answer has no HTTP status.
        return body === undefined ? FAILED : readAnswer(body, 200);
      }
      const answer = await send(
        platform,
        {
          url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(request),
        },
        signal,
        timeoutMs,
      );
      if (!answer.ok) return FAILED;
      return readAnswer(json(answer.response.body), answer.response.status);
    },
  };
}

function readAnswer(body: unknown, status: number): RpcAnswer {
  // A gateway can answer JSON that is not JSON-RPC; that is no node answer.
  // A 4xx from it, such as a body size limit, does not change on a retry. A 408 or a 429 can.
  if (field(body, 'jsonrpc') !== '2.0') {
    return status >= 400 && status < 500 && status !== 408 && status !== 429 ? GATEWAY : FAILED;
  }
  const error = field(body, 'error');
  const code = field(error, 'code');
  // -32768 to -32000 are JSON-RPC transport and server errors, for example from a gateway.
  if (typeof code === 'number' && code >= -32_768 && code <= -32_000) return FAILED;
  if (error !== undefined && error !== null) return { kind: 'error', error };
  const result = field(body, 'result');
  // `null` is a real result, for example no block at a height.
  return status === 200 && result !== undefined ? { kind: 'result', result } : FAILED;
}

/** `undefined` when the socket fails, closes, or times out before the answer. */
function overSocket(
  Socket: NodeSocketConstructor,
  url: string,
  request: { readonly id: number },
  signal: AbortSignalLike | undefined,
  timeoutMs: number,
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(new CancelledError('caller'));
  return new Promise<unknown>((resolve, reject) => {
    let socket: NodeSocket | undefined;
    let done = false;
    const finish = (settle: () => void): void => {
      if (done) return;
      done = true;
      clearTimer(timer);
      signal?.removeEventListener('abort', onAbort);
      socket?.close();
      settle();
    };
    const onAbort = (): void => finish(() => reject(new CancelledError('caller')));
    const timer = setTimer(() => finish(() => resolve(undefined)), timeoutMs);
    signal?.addEventListener('abort', onAbort);
    try {
      socket = new Socket(url);
    } catch {
      // A browser throws here, for example on a page that the URL makes mixed content.
      finish(() => resolve(undefined));
      return;
    }
    const opened = socket;
    opened.addEventListener('open', () => opened.send(JSON.stringify(request)));
    opened.addEventListener('message', ({ data }) => {
      const body = typeof data === 'string' ? json(data) : undefined;
      if (field(body, 'id') === request.id) finish(() => resolve(body));
    });
    opened.addEventListener('close', () => finish(() => resolve(undefined)));
    opened.addEventListener('error', () => finish(() => resolve(undefined)));
  });
}

/**
 * `nodeRefusal` reads the node codes from the joined form `<code>: <message>: <data>`.
 * For an error with another shape, it reads the error as joined text.
 */
function refusalMessage(error: unknown): string {
  const code = field(error, 'code');
  const message = field(error, 'message');
  if (typeof code !== 'number' || typeof message !== 'string') {
    return typeof error === 'string' ? error : JSON.stringify(error);
  }
  const data = field(error, 'data');
  if (data === undefined) return `${code}: ${message}`;
  return `${code}: ${message}: ${typeof data === 'string' ? data : JSON.stringify(data)}`;
}

export type SubmitOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly error: NodeRefusedError }
  /** No node saw the bytes, and a send again gets the same answer. */
  | { readonly kind: 'stopped'; readonly error: NodeRefusedError }
  | { readonly kind: 'failed' };

const GATEWAY_REFUSED = { reason: 'gateway-refused', action: 'stop', newProof: false } as const;

/** One send. "Already imported" is `accepted`. */
export async function submitOnce(
  node: NodeClient,
  tx: PaidTransaction,
  callIndex: CallIndex,
  signal: AbortSignalLike | undefined,
): Promise<SubmitOutcome> {
  const answer = await node.call(
    'author_submitExtrinsic',
    [extrinsicHex(tx.bytes, callIndex)],
    signal,
  );
  if (answer.kind === 'result') return { kind: 'accepted' };
  if (answer.kind === 'failed') return answer;
  if (answer.kind === 'gateway')
    return { kind: 'stopped', error: new NodeRefusedError(GATEWAY_REFUSED, undefined) };
  const error = nodeRefusal([refusalMessage(answer.error)]);
  return error ? { kind: 'refused', error } : { kind: 'accepted' };
}
