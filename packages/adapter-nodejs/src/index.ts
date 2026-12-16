import {
  fetchHttp,
  loadOnce,
  processLock,
  randomBytes,
  type Platform,
} from '@midnight-ntwrk/mn-passport-core';
import { fileStore } from './store.js';

export interface NodePlatformOptions {
  /** The store keeps its files here and removes no other file. A key has at most 120 UTF-8 bytes. */
  readonly storeDir: string;
}

// One after the other: in parallel, a compiled contract can run before its runtime is ready.
async function load(): Promise<void> {
  await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');
  await import('@midnightntwrk/ledger-v9');
}

/** `http` rejects a redirect with `NetworkError`, the same as a network failure. */
export function nodePlatform(options: NodePlatformOptions): Platform {
  if (options.storeDir === '') throw new TypeError('storeDir is empty.');
  return {
    http: fetchHttp,
    randomBytes,
    loadRuntimes: loadOnce(load),
    store: fileStore(options.storeDir),
    webauthn: undefined,
    lock: processLock(),
  };
}
