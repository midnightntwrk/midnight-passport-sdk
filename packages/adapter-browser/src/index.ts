import { fetchHttp, loadOnce, randomBytes, type Platform } from '@midnight-ntwrk/mn-passport-core';
import { loadRuntimes } from './runtimes.js';
import { indexedDbStore } from './store.js';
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
  return {
    http: fetchHttp,
    randomBytes,
    loadRuntimes: loadOnce(loadRuntimes),
    store: indexedDbStore(namespace),
    webauthn: typeof PublicKeyCredential === 'function' ? browserWebAuthn : undefined,
  };
}
