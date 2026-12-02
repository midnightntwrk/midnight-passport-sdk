import { fetchHttp, loadOnce, randomBytes, type Platform } from '@midnight-ntwrk/mn-passport-core';
import { loadRuntimes } from './runtimes.js';
import { indexedDatabase, indexedDbDeviceKeys, indexedDbStore } from './store.js';
import { browserWebAuthn } from './webauthn.js';

export { WebAuthnError } from './webauthn.js';

export interface BrowserPlatformOptions {
  /** The name of the IndexedDB database. */
  readonly namespace?: string;
}

/** The app bundle needs the `passportWasm` plugin. Call `loadRuntimes()` before you import a module that reaches the runtimes. */
export function browserPlatform(options: BrowserPlatformOptions = {}): Platform {
  const namespace = options.namespace ?? 'mn-passport';
  if (namespace === '') throw new TypeError('namespace is empty.');
  const db = indexedDatabase(namespace);
  return {
    http: fetchHttp,
    randomBytes,
    loadRuntimes: loadOnce(loadRuntimes),
    store: indexedDbStore(db),
    deviceKeys: indexedDbDeviceKeys(db),
    webauthn: typeof PublicKeyCredential === 'function' ? browserWebAuthn : undefined,
    // An insecure context has no Web Locks.
    ...(typeof navigator !== 'undefined' && 'locks' in navigator
      ? { lock: (name, fn) => navigator.locks.request(name, fn) }
      : {}),
  };
}
