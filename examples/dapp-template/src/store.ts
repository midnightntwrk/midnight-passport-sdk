import type { LocalStore } from '@midnight-ntwrk/mn-passport-core';

// A held grant has bytes and bigints, which JSON cannot hold, so each one is tagged.
const encode = (data: unknown): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify(data, (_key, value: unknown) =>
      typeof value === 'bigint'
        ? { $bigint: value.toString() }
        : value instanceof Uint8Array
          ? { $bytes: Array.from(value) }
          : value,
    ),
  );

const decode = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder().decode(bytes), (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null) return value;
    if ('$bigint' in value && typeof value.$bigint === 'string') return BigInt(value.$bigint);
    if ('$bytes' in value && Array.isArray(value.$bytes)) return Uint8Array.from(value.$bytes);
    return value;
  });

/** `T` is the caller's promise: only this module writes these keys. */
export async function load<T>(store: LocalStore, key: string): Promise<T | undefined> {
  const bytes = await store.get(key);
  return bytes === undefined ? undefined : (decode(bytes) as T);
}

export const keep = (store: LocalStore, key: string, data: unknown): Promise<void> =>
  store.set(key, encode(data));
