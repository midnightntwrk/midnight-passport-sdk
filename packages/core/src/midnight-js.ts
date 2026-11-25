import { Effect } from 'effect';
import { UpstreamError } from './upstream-error.js';

// The foundation has no platform types, so `AbortSignal` is not in scope.
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

// Reads identifiers only, never the message. Undefined when a getter throws.
function toUpstreamError(reason: unknown): UpstreamError | undefined {
  try {
    const ctor = field(reason, 'constructor');
    return new UpstreamError({
      sourceTag:
        text(field(reason, '_tag')) ??
        text(field(reason, 'name')) ??
        text(typeof ctor === 'function' ? ctor.name : undefined),
      sourceCode: text(field(reason, 'code')),
    });
  } catch {
    return undefined;
  }
}

const failed = (reason: unknown): Effect.Effect<never, UpstreamError> => {
  const error = toUpstreamError(reason);
  return error ? Effect.fail(error) : Effect.die(new UpstreamError({}));
};

/**
 * Every rejection becomes an `UpstreamError`, and a reason that cannot be read
 * a defect. Interruption aborts `signal`.
 */
export const fromPromise = <A>(
  run: (signal: AbortSignalLike) => Promise<A>,
): Effect.Effect<A, UpstreamError> =>
  Effect.catch(
    // `tryPromise` passes no signal to a function with no declared parameter.
    Effect.tryPromise({ try: (signal: AbortSignalLike) => run(signal), catch: (reason) => reason }),
    failed,
  );
