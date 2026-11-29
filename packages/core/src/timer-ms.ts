// A host timer fires a longer delay at once.
const MAX_TIMER_MS = 2_147_483_647;

/** Throws `RangeError` unless `ms` is an integer from 0 to 2,147,483,647. */
export function checkTimerMs(name: string, ms: number): number {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be an integer from 0 to ${MAX_TIMER_MS}.`);
  }
  return ms;
}
