import type { LocalStore } from '@midnight-ntwrk/mn-passport-core';

// `core` tests cannot import `dev`, because `dev` depends on `core`.
/** `beforeSet` can throw to fail a write before it lands. */
export const memoryStore = (
  beforeSet?: () => void,
): LocalStore & { readonly entries: Map<string, Uint8Array> } => {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    get: (k) => Promise.resolve(entries.get(k)),
    set: async (k, v) => {
      // The platform stores refuse a longer key.
      if (new TextEncoder().encode(k).length > 120) throw new TypeError('The key is too long.');
      beforeSet?.();
      entries.set(k, v);
    },
    delete: (k) => Promise.resolve(void entries.delete(k)),
    keys: () => Promise.resolve([...entries.keys()]),
    wipe: () => Promise.resolve(entries.clear()),
  };
};
