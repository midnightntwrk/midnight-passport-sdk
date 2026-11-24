import type { LocalStore } from '@midnight-ntwrk/mn-passport-core';


export function memoryStore(): LocalStore {
  const entries = new Map<string, Uint8Array>();
  return {
    get: async (key) => entries.get(key),
    set: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
    keys: async () => [...entries.keys()],
    wipe: async () => entries.clear(),
  };
}
