import type { AbortSignalLike } from './seams/common.js';
import { CancelledError } from './seams/errors.js';

// `core` has no platform types. Every supported runtime has these timers.
interface Timers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const host = globalThis as typeof globalThis & Timers;

/** Resolves after `ms`. An abort rejects it with `CancelledError`. */
export function sleep(ms: number, signal: AbortSignalLike | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError('caller'));
    const onAbort = (): void => {
      host.clearTimeout(timer);
      reject(new CancelledError('caller'));
    };
    const timer = host.setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener('abort', onAbort);
  });
}
