import type { AbortSignalLike } from './common.js';

export interface HttpRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string;
  /** An abort rejects with `CancelledError`. For a deadline, pass `AbortSignal.timeout(ms)`. */
  readonly signal?: AbortSignalLike;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

/**
 * Not encrypted: never store a secret or private state in it. A key over 120
 * UTF-8 bytes rejects with `TypeError`.
 */
export interface LocalStore {
  get(key: string): Promise<Uint8Array | undefined>;
  set(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<readonly string[]>;
  /** Removes every entry that the SDK stored. */
  wipe(): Promise<void>;
}

/** The two values of the WebAuthn PRF extension, each 32 bytes in an output. */
export interface WebAuthnPrfValues {
  readonly first: Uint8Array;
  readonly second?: Uint8Array;
}

export interface WebAuthnCreateOptions {
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: Uint8Array; readonly name: string; readonly displayName: string };
  readonly challenge: Uint8Array;
  readonly excludeCredentialIds?: readonly Uint8Array[];
  /** A create always turns PRF on where the authenticator has it. These inputs also read it now. */
  readonly prf?: WebAuthnPrfValues;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignalLike;
}

export interface WebAuthnCreated {
  readonly credentialId: Uint8Array;
  readonly clientDataJSON: Uint8Array;
  readonly attestationObject: Uint8Array;
  /** DER SPKI, when the platform gives it. */
  readonly publicKey: Uint8Array | undefined;
  /** Secret. Many authenticators give it only on a later get. The receiver zeros it. */
  readonly prf: WebAuthnPrfValues | undefined;
  /** The UV flag of the authenticator data. */
  readonly userVerified: boolean;
}

export interface WebAuthnGetOptions {
  readonly rpId: string;
  readonly challenge: Uint8Array;
  readonly allowCredentialIds?: readonly Uint8Array[];
  readonly prf?: WebAuthnPrfValues;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignalLike;
}

export interface WebAuthnAssertion {
  readonly credentialId: Uint8Array;
  readonly clientDataJSON: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly signature: Uint8Array;
  readonly userHandle: Uint8Array | undefined;
  /** Secret. `undefined` when the authenticator has no PRF. The receiver zeros it. */
  readonly prf: WebAuthnPrfValues | undefined;
  /** The UV flag of the authenticator data. */
  readonly userVerified: boolean;
}

/** A dismissed prompt rejects with `CancelledError` (`by: 'user'`). */
export interface WebAuthn {
  create(options: WebAuthnCreateOptions): Promise<WebAuthnCreated>;
  get(options: WebAuthnGetOptions): Promise<WebAuthnAssertion>;
}

/** A Web Crypto AES-256-GCM key. Only the owner kernel encrypts with it. */
export interface DeviceKey {
  readonly type: string;
  /** Always `false`: the key never leaves Web Crypto. */
  readonly extractable: boolean;
}

/** Keys that stay on this device across reloads. A wipe of the store deletes them. */
export interface DeviceKeys {
  /** Replaces any key of the same name. */
  create(name: string): Promise<DeviceKey>;
  get(name: string): Promise<DeviceKey | undefined>;
  delete(name: string): Promise<void>;
}

/** Gives the result of `fn`. A throw from `fn` releases the name. */
export type PlatformLock = <A>(name: string, fn: () => Promise<A>) => Promise<A>;

export interface Platform {
  /**
   * Does not follow a redirect. A redirect or a network failure rejects with
   * `NetworkError`. Any other status resolves.
   */
  http(request: HttpRequest): Promise<HttpResponse>;
  /** From the platform's cryptographic random source. */
  randomBytes(length: number): Uint8Array;
  /** Idempotent. */
  loadRuntimes(): Promise<void>;
  readonly store: LocalStore;
  /** `undefined` where the platform has no WebAuthn. */
  readonly webauthn: WebAuthn | undefined;
  /** Absent where the platform cannot keep a key out of reach of the app. */
  readonly deviceKeys?: DeviceKeys;
  /**
   * Runs one holder of a name at a time, in every tab of the origin or every caller of the
   * process. Absent where the platform cannot lock.
   */
  readonly lock?: PlatformLock;
}
