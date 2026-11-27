import {
  TimeoutError,
  UpstreamError,
  openCall,
  untilEnded,
  type AbortSignalLike,
  type Platform,
} from '@midnight-ntwrk/mn-passport-core';

export type Ledger = typeof import('@midnightntwrk/ledger-v9');

/**
 * Loads the WASM runtimes and ledger-v9. A failure or no load within
 * `timeoutMs` is an `UpstreamError` with no upstream text; an abort ends the wait.
 */
export async function loadLedger(
  platform: Platform,
  signal: AbortSignalLike | undefined,
  timeoutMs: number,
): Promise<Ledger> {
  const fail = (sourceTag: string) => (cause: unknown) => {
    throw new UpstreamError({ sourceTag, cause });
  };
  const call = openCall(signal, timeoutMs);
  try {
    return await untilEnded(call, () =>
      platform
        .loadRuntimes()
        .then(
          () => import('@midnightntwrk/ledger-v9').catch(fail('ledger-v9')),
          fail('loadRuntimes'),
        ),
    );
  } catch (error) {
    if (call.ended() instanceof TimeoutError)
      throw new UpstreamError({ sourceTag: 'loadRuntimes' });
    throw error;
  } finally {
    call.close();
  }
}

/** Epoch milliseconds of the earliest intent ttl: after it, no ledger takes the bytes. */
export function earliestTtl(
  intents: ReadonlyMap<number, { readonly ttl: Date }> | undefined,
): number | undefined {
  const times = [...(intents?.values() ?? [])].map((intent) => intent.ttl.getTime());
  return times.length > 0 ? Math.min(...times) : undefined;
}
