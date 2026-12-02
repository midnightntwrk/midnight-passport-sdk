import {
  CancelledError,
  NetworkError,
  PassportError,
  RateLimitedError,
  openCall,
  untilEnded,
  type AbortSignalLike,
} from '@midnight-ntwrk/mn-passport-core';

/**
 * The provider calls that the adapter uses, with the provider SDK's own names. `refreshUser`,
 * `updateUser`, and the wallet account fit as they are. The provider types `hashFunction` as
 * its own enum, so the caller wraps `signRawMessage` to pass the enum value.
 */
export interface WaasClient<W extends { readonly address: string } = { readonly address: string }> {
  /** `address` is the EVM address of the wallet, `0x` hex, in any case. */
  readonly walletAccount: W;
  readonly waas: {
    signRawMessage(args: {
      message: string;
      rawSign: { payload: string; hashFunction: 'sha256' };
      walletAccount: W;
    }): Promise<{ readonly signature: string }>;
  };
  updateUser(params: { userFields: { metadata: Record<string, unknown> } }): Promise<unknown>;
  /**
   * Atomically replace the whole object only if it still matches the last snapshot.
   * Return false on conflict. Required for coordination across devices.
   */
  compareAndSetMetadata?(expected: unknown, next: Record<string, unknown>): Promise<boolean>;
  refreshUser(): Promise<{ readonly metadata?: unknown }>;
}

export type Step = <A>(start: () => Promise<A>) => Promise<A>;

// Provider error text can hold a URL or a request body, so none is kept.
function fromProvider(error: unknown): PassportError {
  if (error instanceof PassportError) return error;
  const field = (key: string): unknown =>
    typeof error === 'object' && error !== null ? Reflect.get(error, key) : undefined;
  if (field('status') === 429) return new RateLimitedError();
  if (field('code') === 'user_rejected') return new CancelledError('user');
  return new NetworkError();
}

/** An abort stops the steps that have not started. A provider call takes no signal. */
export async function withCall<A>(
  signal: AbortSignalLike | undefined,
  body: (step: Step) => Promise<A>,
): Promise<A> {
  const call = openCall(signal, undefined);
  try {
    return await body((start) =>
      untilEnded(call, start).catch((error: unknown) => {
        throw fromProvider(error);
      }),
    );
  } finally {
    call.close();
  }
}
