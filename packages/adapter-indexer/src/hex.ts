import { fromHex } from '@midnight-ntwrk/mn-passport-core';

/** `undefined` unless `value` is non-empty, even-length hex with no `0x`. */
export const decodeHex = (value: unknown): Uint8Array | undefined =>
  typeof value === 'string' && value !== '' ? fromHex(value) : undefined;
