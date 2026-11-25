import { Effect } from 'effect';
import { fromPromise } from '../../../../packages/core/src/midnight-js.js';

export function probe(): Promise<string> {
  return Effect.runPromise(fromPromise(() => Promise.resolve('promise')));
}
