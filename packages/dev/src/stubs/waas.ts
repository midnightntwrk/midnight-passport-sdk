import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

export interface StubWaasOptions {
  /** 32 bytes. The wallet key. */
  readonly secretKey: Uint8Array;
  /** The user metadata at the start. */
  readonly metadata?: Record<string, unknown>;
}

export interface StubWaasRawSign {
  readonly message: string;
  readonly rawSign: { readonly payload: string; readonly hashFunction: string };
  readonly walletAccount: { readonly address: string };
}

/** Error fields as the provider SDK sets them. */
export class StubWaasError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(name: string, code: string, status?: number) {
    super(status === undefined ? code : `Request failed with status ${status}`);
    this.name = name;
    this.code = code;
    this.status = status;
  }
}

export interface StubWaas {
  readonly walletAccount: { readonly address: string };
  readonly waas: {
    signRawMessage(args: StubWaasRawSign): Promise<{ readonly signature: string }>;
  };
  updateUser(params: {
    readonly userFields: { readonly metadata: Record<string, unknown> };
  }): Promise<undefined>;
  refreshUser(): Promise<{ readonly metadata: Record<string, unknown> }>;
  /** Each metadata object that the store kept, as stored JSON, in order. */
  readonly writes: readonly string[];
  /** The number of provider calls so far. */
  calls(): number;
  /** The next sign acts as if the user dismissed the prompt. */
  dismissNextPrompt(): void;
  /** The next call never settles. The provider SDK takes no signal. */
  holdNext(): void;
  /** The next call rejects with HTTP 429. */
  rateLimitNext(): void;
}

// The live store kept 1500 bytes and refused 2100.
const MAX_OBJECT_BYTES = 2000;

const apiError = (status: number): StubWaasError =>
  new StubWaasError('APIError', 'api_error', status);

// The live store gave keys back in its own order.
const reorder = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reorder);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .reverse()
      .map((key) => [key, reorder(Reflect.get(value, key))]),
  );
};

const copy = (json: string): Record<string, unknown> => JSON.parse(json) as Record<string, unknown>;

/**
 * A wallet-as-a-service provider as it behaved live: a write replaces the whole metadata
 * object, with no compare-and-swap, and two signatures over one digest differ.
 */
export function createStubWaas(options: StubWaasOptions): StubWaas {
  const secretKey = options.secretKey.slice();
  const publicKey = secp256k1.getPublicKey(secretKey, false);
  // The provider gives a mixed-case (checksummed) address.
  const address = `0x${bytesToHex(keccak_256(publicKey.slice(1)).slice(-20)).toUpperCase()}`;
  let stored = JSON.stringify(reorder(options.metadata ?? {}));
  const writes: string[] = [];
  let count = 0;
  let dismiss = false;
  let hold = false;
  let limit = false;

  const step = async <A>(work: () => A): Promise<A> => {
    count += 1;
    if (hold) {
      hold = false;
      return new Promise<A>(() => {});
    }
    // A zero timer lets two callers interleave, one step each.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (limit) {
      limit = false;
      throw apiError(429);
    }
    return work();
  };

  return {
    walletAccount: { address },
    waas: {
      signRawMessage: ({ message, rawSign, walletAccount }) =>
        step(() => {
          if (dismiss) {
            dismiss = false;
            throw new StubWaasError('UserRejectedError', 'user_rejected');
          }
          // The provider recomputes the digest from the preimage and refuses a mismatch.
          const valid =
            /^[0-9a-f]{64}$/i.test(message) &&
            rawSign.hashFunction === 'sha256' &&
            /^([0-9a-f]{2})*$/i.test(rawSign.payload) &&
            bytesToHex(sha256(hexToBytes(rawSign.payload))) === message.toLowerCase() &&
            walletAccount.address === address;
          if (!valid) throw apiError(400);
          const recovered = secp256k1.sign(hexToBytes(message), secretKey, {
            prehash: false,
            extraEntropy: true,
            format: 'recovered',
          });
          const v = 27 + (recovered[0] ?? 0);
          return { signature: `0x${bytesToHex(recovered.slice(1))}${v.toString(16)}` };
        }),
    },
    updateUser: ({ userFields }) =>
      step(() => {
        const json = JSON.stringify(reorder(userFields.metadata));
        if (new TextEncoder().encode(json).length > MAX_OBJECT_BYTES) throw apiError(400);
        stored = json;
        writes.push(json);
        return undefined;
      }),
    refreshUser: () => step(() => ({ metadata: copy(stored) })),
    writes,
    calls: () => count,
    dismissNextPrompt() {
      dismiss = true;
    },
    holdNext() {
      hold = true;
    },
    rateLimitNext() {
      limit = true;
    },
  };
}
