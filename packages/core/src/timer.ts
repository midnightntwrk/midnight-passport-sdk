import { PassportError } from './passport-error.js';
import type { AbortSignalLike } from './seams/common.js';
import { CancelledError, TimeoutError } from './seams/errors.js';
import { checkTimerMs } from './timer-ms.js';

// `core` has no platform types. Every supported runtime has these globals.
const host = globalThis as typeof globalThis & {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  AbortController: new () => { readonly signal: AbortSignalLike; abort(): void };
};

// The handle is a number in a browser and an object in Node.js. Only `clearTimer` reads it.
export const setTimer = (run: () => void, ms: number): unknown => host.setTimeout(run, ms);
export const clearTimer = (handle: unknown): void => host.clearTimeout(handle);

export interface Clock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const hostClock: Clock = {
  now: () => Date.now(),
  setTimeout: setTimer,
  clearTimeout: clearTimer,
};

/** One call: the caller's signal and the deadline end it. */
export interface Call {
  readonly signal: AbortSignalLike;
  readonly deadlineAt: number;
  /** The error that ended the call, once it ended. */
  ended(): PassportError | undefined;
  /** Ends the call with `error`, unless it already ended. */
  fail(error: PassportError): void;
  /** Call it once the call settles. Work still in flight then rejects with `CancelledError`. */
  close(): void;
}

/**
 * With no `timeoutMs`, only the signal ends the call. The deadline ends it with `TimeoutError`.
 * Throws `RangeError` for a timeout that a host timer cannot hold.
 */
export function openCall(
  signal: AbortSignalLike | undefined,
  timeoutMs: number | undefined,
  clock: Clock = hostClock,
): Call {
  if (timeoutMs !== undefined) checkTimerMs('timeoutMs', timeoutMs);
  const controller = new host.AbortController();
  let reason: PassportError | undefined;
  const end = (error: PassportError): void => {
    if (reason !== undefined) return;
    reason = error;
    controller.abort();
  };
  const onAbort = (): void => end(new CancelledError('caller'));
  if (signal?.aborted) onAbort();
  signal?.addEventListener('abort', onAbort);
  const timer =
    timeoutMs === undefined
      ? undefined
      : clock.setTimeout(() => end(new TimeoutError(timeoutMs)), timeoutMs);
  return {
    signal: controller.signal,
    deadlineAt: clock.now() + (timeoutMs ?? Infinity),
    ended: () => reason,
    fail: end,
    close() {
      if (timer !== undefined) clock.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      end(new CancelledError('caller'));
    },
  };
}

// Starts no work on an ended call. Rejects with the call's error once the call
// ends, even if the work never settles, and also when the work settles after it.
export function untilEnded<A>(call: Call, start: () => Promise<A>): Promise<A> {
  return new Promise<A>((resolve, reject) => {
    const ended = call.ended();
    if (ended !== undefined) return reject(ended);
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- The signal aborts only after `ended()` holds the error.
    const onEnd = (): void => reject(call.ended());
    call.signal.addEventListener('abort', onEnd);
    const settle = (): PassportError | undefined => {
      call.signal.removeEventListener('abort', onEnd);
      return call.ended();
    };
    let work: Promise<A>;
    try {
      work = start();
    } catch (error) {
      settle();
      return reject(error);
    }
    work.then(
      (value) => {
        const ended = settle();
        if (ended === undefined) resolve(value);
        else reject(ended);
      },
      (error: unknown) => reject(settle() ?? error),
    );
  });
}

/** Resolves after `ms`. An abort rejects it with `CancelledError`. */
export function sleep(ms: number, signal: AbortSignalLike | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError('caller'));
    const onAbort = (): void => {
      clearTimer(timer);
      reject(new CancelledError('caller'));
    };
    const timer = setTimer(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener('abort', onAbort);
  });
}
