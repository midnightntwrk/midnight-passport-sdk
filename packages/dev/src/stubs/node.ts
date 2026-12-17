import type { BlockRef, HttpRequest, HttpResponse } from '@midnight-ntwrk/mn-passport-core';

export type RpcAnswer =
  | { readonly result: unknown }
  | {
      readonly error: { readonly code: number; readonly message?: string; readonly data?: string };
    };

export type RpcMethod = (params: readonly unknown[]) => RpcAnswer | Promise<RpcAnswer>;

/** The members of a browser WebSocket that a JSON-RPC client uses. */
export interface StubSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
}

/**
 * A node over JSON-RPC that knows `chain_getBlockHash`, `chain_getHeader`, `chain_getBlock`, and
 * `author_submitExtrinsic`. On the wire a hash has a `0x` prefix and a block number is hex, as on
 * midnight-node.
 */
export interface StubNode {
  /** Give it to `createStubPlatform` as `http`, or to `answer`. */
  readonly http: (request: HttpRequest) => Promise<HttpResponse>;
  /** Each socket reaches this node, at any URL. A dropped call closes it before the answer. */
  readonly WebSocket: new (url: string) => StubSocket;
  /** Adds an empty block on top of the best block, and makes it the best block. */
  addBlock(): BlockRef;
  /**
   * Adds a block that holds `extrinsics` on `parent` (default: the best block), and makes it the
   * best block. The hashes are in wire form, so a block on an older parent starts a fork.
   */
  add(hash: string, extrinsics?: readonly string[], parent?: string): void;
  best(): BlockRef;
  /** Answers each later call of `method`. Without it, the method is not found. */
  on(method: string, answer: RpcMethod): void;
  /** Drops that many next calls of each method; `'*'` counts calls of any method. */
  drops: Record<string, number>;
  /** When each submit reached the node, dropped or not. */
  readonly submitTimes: number[];
  /** While set, each submit gets this error. */
  refusal: { readonly code: number; readonly message?: string; readonly data?: string } | undefined;
  /** Runs with each extrinsic that the node takes. */
  onSubmit: ((extrinsic: string) => void) | undefined;
  /** While set, an HTTP body over this many characters gets a gateway's 403 page. */
  httpBodyLimit: number | undefined;
}

interface Block extends BlockRef {
  readonly parent: string;
  readonly extrinsics: readonly string[];
}

const METHOD_NOT_FOUND = -32601;
const PARSE_ERROR = -32700;

const hashAt = (height: number): string => height.toString(16).padStart(64, '0');
const wire = (hash: string): string => `0x${hash}`;
const bare = (hash: string): string => (hash.startsWith('0x') ? hash.slice(2) : hash);

const text = (request: HttpRequest): string =>
  typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);

function body(text: string): { id?: unknown; method?: unknown; params?: unknown } {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    return {};
  }
}

/** Starts with the genesis block, at height 0. */
export function createStubNode(): StubNode {
  const genesis: Block = { height: 0, hash: hashAt(0), parent: hashAt(0), extrinsics: [] };
  const blocks = new Map<string, Block>([[genesis.hash, genesis]]);
  let bestHash = genesis.hash;
  const methods = new Map<string, RpcMethod>();
  const best = (): Block => blocks.get(bestHash) ?? genesis;
  const find = (hash: unknown): Block | undefined =>
    typeof hash === 'string' ? blocks.get(bare(hash)) : undefined;
  // Walks parents from the best block, so a height names a block of the best chain only.
  const atHeight = (height: number): Block | undefined => {
    let block: Block | undefined = best();
    while (block && block.height > height) block = blocks.get(block.parent);
    return block?.height === height ? block : undefined;
  };
  const header = (block: Block | undefined) =>
    block && { number: `0x${block.height.toString(16)}`, parentHash: wire(block.parent) };

  const node: StubNode = {
    async http(request) {
      const sent = text(request);
      if (node.httpBodyLimit !== undefined && sent.length > node.httpBodyLimit) {
        return {
          status: 403,
          headers: { 'content-type': 'text/html' },
          body: new TextEncoder().encode('<html><h1>403 Forbidden</h1></html>'),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(await rpc(sent)),
      };
    },
    WebSocket: class implements StubSocket {
      readonly #listeners: [string, (event: { readonly data: unknown }) => void][] = [];
      #open = true;

      constructor() {
        setTimeout(() => this.#emit('open', undefined), 0);
      }

      addEventListener(type: string, listener: (event: { readonly data: unknown }) => void): void {
        this.#listeners.push([type, listener]);
      }

      send(data: string): void {
        // A rejection is a dropped call, which ends in the close.
        void rpc(data).then(
          (reply) => this.#emit('message', reply),
          () => this.close(),
        );
      }

      close(): void {
        if (!this.#open) return;
        this.#emit('close', undefined);
        this.#open = false;
      }

      #emit(type: string, data: unknown): void {
        if (!this.#open) return;
        for (const [name, listener] of this.#listeners) if (name === type) listener({ data });
      }
    },
    addBlock() {
      const height = best().height + 1;
      node.add(wire(hashAt(height)));
      return { height, hash: hashAt(height) };
    },
    add(hash, extrinsics = [], parent = wire(bestHash)) {
      const height = (find(parent)?.height ?? 0) + 1;
      blocks.set(bare(hash), { height, hash: bare(hash), parent: bare(parent), extrinsics });
      bestHash = bare(hash);
    },
    best() {
      const { height, hash } = best();
      return { height, hash };
    },
    on(method, answer) {
      methods.set(method, answer);
    },
    drops: {},
    submitTimes: [],
    refusal: undefined,
    onSubmit: undefined,
    httpBodyLimit: undefined,
  };

  // Throws on a dropped call, as a reset connection does.
  async function rpc(sent: string): Promise<string> {
    const { id = null, method, params } = body(sent);
    if (method === 'author_submitExtrinsic') node.submitTimes.push(Date.now());
    for (const key of ['*', method]) {
      if (typeof key !== 'string' || (node.drops[key] ?? 0) <= 0) continue;
      node.drops[key] = (node.drops[key] ?? 0) - 1;
      throw new Error('connection reset');
    }
    const call = typeof method === 'string' ? methods.get(method) : undefined;
    const answer: RpcAnswer =
      typeof method !== 'string'
        ? { error: { code: PARSE_ERROR } }
        : call
          ? await call(Array.isArray(params) ? params : [])
          : { error: { code: METHOD_NOT_FOUND, message: `${method} is not found` } };
    return JSON.stringify({ jsonrpc: '2.0', id, ...answer });
  }

  methods.set('chain_getBlockHash', ([height]) => {
    if (height === undefined || height === null) return { result: wire(best().hash) };
    const block = typeof height === 'number' ? atHeight(height) : undefined;
    return { result: block ? wire(block.hash) : null };
  });
  methods.set('chain_getHeader', ([hash]) => {
    if (hash === undefined || hash === null) return { result: header(best()) };
    return { result: header(find(hash)) ?? null };
  });
  methods.set('chain_getBlock', ([hash]) => {
    const block = find(hash);
    return {
      result: block ? { block: { header: header(block), extrinsics: block.extrinsics } } : null,
    };
  });
  methods.set('author_submitExtrinsic', ([extrinsic]) => {
    if (node.refusal) return { error: node.refusal };
    node.onSubmit?.(typeof extrinsic === 'string' ? extrinsic : '');
    return { result: wire(hashAt(99)) };
  });
  return node;
}
