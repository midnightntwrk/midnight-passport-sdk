import {
  CancelledError,
  ascii,
  be32,
  createSoftwareKeyProvider,
  fromHex,
  grantOriginHash,
  grantSpentCommit,
  sameBytes,
  jubjubDigestSign,
  jubjubWireKey,
  randomJubjubScalar,
  sleep,
  swapPointEndian,
  toHex,
  type CallOptions,
  type ContractAddress,
  type DeviceKey,
  type Indexer,
  type KeyProvider,
  type LocalStore,
  type Platform,
  type PlatformLock,
} from '@midnight-ntwrk/mn-passport-core';
import {
  AccountMissingError,
  GrantAnswerError,
  checkGrantAnswer,
  grantActiveAt,
  opensGrant,
  readGrant,
  type CheckedGrant,
  type GrantAnswerRefusal,
  type GrantCheckModule,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  GRANT_REQUEST_MAX_LIFETIME_SECONDS,
  PROTOCOL_VERSION,
  encodeGrantProof,
  encodeGrantRequest,
  grantRequestDigest,
  grantRequestUrl,
  readGrantResponse,
  readRequestedGrants,
  requestedGrantsJson,
  toBase64url,
  type BrowserGrantRequest,
  type BrowserGrantResponse,
  type GrantScope,
  type RequestedGrantJson,
} from '@midnight-ntwrk/mn-passport-protocol';

declare const crypto: {
  readonly subtle: {
    encrypt(
      algorithm: {
        readonly name: 'AES-GCM';
        readonly iv: Uint8Array;
        readonly additionalData: Uint8Array;
      },
      key: DeviceKey,
      data: Uint8Array,
    ): Promise<ArrayBuffer>;
    decrypt(
      algorithm: {
        readonly name: 'AES-GCM';
        readonly iv: Uint8Array;
        readonly additionalData: Uint8Array;
      },
      key: DeviceKey,
      data: Uint8Array,
    ): Promise<ArrayBuffer>;
  };
};

export interface GrantRequestInput {
  /**
   * Without `deviceKeys` the request throws. Without `lock`, two first requests in two tabs can
   * each make a device key, and a grant sealed under the lost key never signs.
   */
  readonly platform: Pick<Platform, 'randomBytes' | 'store' | 'deviceKeys' | 'lock'>;
  /** The dApp origin as `location.origin` gives it. It is the `client_id`. */
  readonly origin: string;
  /** On `origin`, with no fragment. The answer comes back to this exact string. */
  readonly redirectUri: string;
  /** The Passport app origin. */
  readonly authorizer: string;
  /** CAIP-2, such as `midnight:undeployed`. */
  readonly chain: string;
  /** Leave it out to let the user choose the account. */
  readonly account?: ContractAddress;
  readonly scope: GrantScope;
  /** UNIX seconds. */
  readonly now: number;
}

export interface GrantReceiveInput {
  readonly store: LocalStore;
  readonly module: GrantCheckModule;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  /** `Platform.lock`. Without it, two tabs that receive one answer can both get the grant. */
  readonly lock?: PlatformLock;
}

/** What the dApp keeps to spend. `grantKey` signs with it on this origin only. */
export interface ConnectedGrant extends CheckedGrant {
  /** The grant key, x and y, each 32 bytes big-endian. */
  readonly publicKey: Uint8Array;
  /** The secret under this origin's device key. Useless without that key. */
  readonly sealedKey: Uint8Array;
}

export type GrantAnswer =
  | { readonly result: 'granted'; readonly grant: ConnectedGrant }
  /** `error` is a MIP code, such as `access_denied`. */
  | { readonly result: 'denied' | 'error'; readonly error: string };

/** What the answer is checked against. Plain JSON in the dApp's store. */
interface Pending {
  readonly sealedKey: string;
  readonly authorizer: string;
  readonly chain: string;
  readonly origin: string;
  readonly account?: string;
  readonly pk: string;
  readonly grant: RequestedGrantJson;
}

const DEVICE_KEY = 'grant-keys';
const IV_LENGTH = 12;
// The authorizer's indexer can be ahead of this one, most of all for a new account.
const INDEXED_WAIT_MS = 60_000;
const INDEXED_POLL_MS = 2_000;
const pendingKey = (state: string) => `passport:connect:pending:v1:${state}`;
const noLock: PlatformLock = (_name, fn) => fn();
// A web origin with no path. The authorizer checks the full form.
const ORIGIN = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/;

/** A corrupt local entry is a bug. Only a missing entry means no request is pending. */
async function readPending(store: LocalStore, key: string) {
  const bytes = await store.get(key);
  if (bytes === undefined) return undefined;
  const value: unknown = JSON.parse(String.fromCharCode(...bytes));
  const bad = () => new TypeError('Bad pending grant request.');
  if (typeof value !== 'object' || value === null) throw bad();
  const {
    sealedKey: hex,
    authorizer,
    chain,
    origin,
    account,
    pk,
    grant,
  } = value as Record<string, unknown>;
  const publicKey = typeof pk === 'string' ? fromHex(pk) : undefined;
  const sealedKey = typeof hex === 'string' ? fromHex(hex) : undefined;
  if (
    // The v1 seal holds the IV, a 32-byte scalar and the AES-GCM tag.
    sealedKey?.length !== IV_LENGTH + 32 + 16 ||
    typeof authorizer !== 'string' ||
    typeof chain !== 'string' ||
    typeof origin !== 'string' ||
    (account !== undefined && typeof account !== 'string') ||
    publicKey?.length !== 64
  ) {
    throw bad();
  }
  const wanted = readRequestedGrants([grant]);
  if (typeof wanted === 'string' || wanted[0] === undefined)
    throw new TypeError('Bad pending grant.');
  const asked = {
    chain,
    ...(account === undefined ? {} : { account }),
    clientId: origin,
    publicKey,
    scope: wanted[0].scope,
  };
  return { sealedKey, authorizer, asked };
}

interface SavedGrant {
  readonly grant: ConnectedGrant;
  readonly module: GrantCheckModule;
  readonly indexer: Pick<Indexer, 'callInputs' | 'latestBlockTime'>;
}

type ConnectionResult =
  | { readonly state: 'live'; readonly grant: ConnectedGrant }
  | { readonly state: 'pending' | 'unknown' };

export type Connection =
  | ConnectionResult
  | {
      readonly state: 'none' | 'other-account' | 'gone' | 'stale' | 'revoked' | 'expired' | 'full';
    };

/**
 * Resume a dApp connection from a grant saved by receiveGrant. No navigation or writes.
 * Use the returned grant under its original limits. For a new allowance call requestGrant
 * on explicit user intent. Resolve pending payments and retry unknown reads first.
 * This check does not produce a fresh signed sign-in or authorize a particular payment.
 */
export async function resumeConnection(
  input: Pick<SavedGrant, 'module' | 'indexer'> & {
    readonly platform: Pick<Platform, 'deviceKeys'>;
    readonly origin: string;
    readonly account: ContractAddress | undefined;
    readonly grant: ConnectedGrant | undefined;
  },
  options: CallOptions = {},
): Promise<Connection> {
  const { grant, platform, module, indexer } = input;
  if (!grant) return { state: 'none' };
  if (grant.withdrawal || grant.pending?.length) return { state: 'pending' };
  if (grant.address !== input.account) return { state: 'other-account' };
  if (
    !sameBytes(grant.originHash, grantOriginHash(input.origin)) ||
    !(await platform.deviceKeys?.get(DEVICE_KEY))
  )
    return { state: 'gone' };
  const read = await readGrant({ module, indexer, address: grant.address }, grant.grantId, options);
  if (!read) return { state: 'gone' };
  if (read.status !== 'live') return { state: read.status };
  if (read.record.scope.expires_at !== 0n) {
    const now = await indexer.latestBlockTime(options);
    if (now === undefined) return { state: 'unknown' };
    if (!grantActiveAt(read, BigInt(Math.floor(now / 1000)))) return { state: 'expired' };
  }
  if (
    !opensGrant(read.record, grant.opening) ||
    !sameBytes(read.record.spent_commit, grantSpentCommit(grant.opening.salt, grant.opening.spent))
  )
    return { state: 'stale' };
  if (grant.opening.spent >= read.record.scope.cap && !read.record.scope.read)
    return { state: 'full' };
  return { state: 'live', grant };
}

/**
 * Connect on a user gesture. Reuse a saved allowance under its approved scope, or return
 * a request URL for the proposed scope. Pass a saved grant only for this app and network.
 * A pending payment or unavailable chain time never triggers a replacement.
 */
export async function connect(
  input: GrantRequestInput & { readonly saved?: SavedGrant },
  options: CallOptions = {},
): Promise<ConnectionResult | { readonly state: 'redirect'; readonly url: string }> {
  if (input.saved) {
    const result = await resumeConnection(
      {
        ...input.saved,
        platform: input.platform,
        account: input.account ?? input.saved.grant.address,
        origin: input.origin,
      },
      options,
    );
    if (result.state === 'live' || result.state === 'unknown' || result.state === 'pending')
      return result;
  }
  return { state: 'redirect', url: await requestGrant(input) };
}

/**
 * Makes a JubJub grant key, signs the request with it, and keeps the key in the store, sealed under
 * a device key that cannot leave Web Crypto. Gives the authorizer URL to navigate to. The
 * authorizer refuses a navigation that sends no referrer. Under a `no-referrer` or `same-origin`
 * page policy, navigate with a link that has `referrerpolicy="origin"`.
 */
export async function requestGrant(input: GrantRequestInput): Promise<string> {
  const { platform, origin, now } = input;
  if (!ORIGIN.test(origin)) throw new RangeError('origin must be a web origin.');
  const { deviceKeys } = platform;
  if (deviceKeys === undefined) throw new TypeError('A grant request needs device keys.');
  // `create` replaces a key of the same name, so the read and the create are one step.
  const device = await (platform.lock ?? noLock)(
    `mn-passport:connect:${DEVICE_KEY}`,
    async () => (await deviceKeys.get(DEVICE_KEY)) ?? (await deviceKeys.create(DEVICE_KEY)),
  );
  const state = toBase64url(platform.randomBytes(16));
  const iv = platform.randomBytes(IV_LENGTH);
  const secretKey = be32(randomJubjubScalar((n) => platform.randomBytes(n)));
  try {
    const wireKey = jubjubWireKey(secretKey);
    const pk = toHex(wireKey);
    const grant = { slot: 0, scope: input.scope };
    const fields: BrowserGrantRequest = {
      v: PROTOCOL_VERSION,
      chain: input.chain,
      aud: input.authorizer,
      iat: now,
      exp: now + GRANT_REQUEST_MAX_LIFETIME_SECONDS,
      client_id: origin,
      ...(input.account === undefined ? {} : { account: input.account }),
      grantee: { scheme: 'schnorr_jubjub', pk },
      grants: [grant],
      nonce: toHex(platform.randomBytes(32)),
      redirect_uri: input.redirectUri,
      state,
    };
    const request = encodeGrantRequest(fields);
    const digest = grantRequestDigest(request);
    // Web Crypto copies the data when called, so the secret can be zeroed before the seal settles.
    const sealing = crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: wireKey },
      device,
      secretKey,
    );
    const keySignature = toHex(jubjubDigestSign(secretKey, digest, (n) => platform.randomBytes(n)));
    secretKey.fill(0);
    const sealed = new Uint8Array(await sealing);
    const proof = encodeGrantProof({ type: 'signature', key_signature: keySignature });
    const [grantJson] = requestedGrantsJson([grant]);
    if (grantJson === undefined) throw new TypeError('A grant request has one grant.');
    const pending: Pending = {
      sealedKey: toHex(Uint8Array.from([...iv, ...sealed])),
      authorizer: input.authorizer,
      chain: input.chain,
      origin,
      ...(input.account === undefined ? {} : { account: input.account }),
      pk,
      grant: grantJson,
    };
    await platform.store.set(pendingKey(state), ascii(JSON.stringify(pending)));
    return grantRequestUrl(input.authorizer, request, proof);
  } finally {
    // A throw before the early zero must not leave the secret in memory.
    secretKey.fill(0);
  }
}

/**
 * Checks the answer in the return fragment against the request and against the chain: the
 * redirect gives only the salt and the scope, and the record must open under them. A refused
 * answer throws `GrantAnswerError`. It waits about a minute for the account and grant to
 * reach the indexer before refusing as `not-indexed`. A failed read, timeout or cancellation
 * before deletion starts keeps the request for another try with the same fragment.
 */
export async function receiveGrant(
  input: GrantReceiveInput,
  fragment: string,
  options: CallOptions = {},
): Promise<GrantAnswer> {
  const answer = readGrantResponse(fragment);
  if (answer === undefined) throw new GrantAnswerError('malformed');
  const lock = input.lock ?? noLock;
  for (let waited = 0; ; waited += INDEXED_POLL_MS) {
    try {
      // The pending read and its delete are one step, so a second tab finds no request.
      return await lock(`mn-passport:connect:pending:${answer.state}`, () =>
        receiveUnlocked(input, answer, options),
      );
    } catch (error) {
      const notIndexed = error instanceof GrantAnswerError && error.reason === 'not-indexed';
      if (!notIndexed || waited >= INDEXED_WAIT_MS) throw error;
    }
    await sleep(INDEXED_POLL_MS, options.signal);
  }
}

async function receiveUnlocked(
  input: GrantReceiveInput,
  answer: BrowserGrantResponse,
  options: CallOptions,
): Promise<GrantAnswer> {
  const refuse = (reason: GrantAnswerRefusal) => new GrantAnswerError(reason);
  const checkCancelled = () => {
    if (options.signal?.aborted) throw new CancelledError('caller');
  };
  checkCancelled();
  const key = pendingKey(answer.state);
  const pending = await readPending(input.store, key);
  if (pending === undefined) throw refuse('state');
  const done = () => {
    checkCancelled();
    return input.store.delete(key);
  };
  if (answer.iss !== pending.authorizer) {
    await done();
    throw refuse('answer');
  }
  if (answer.result !== 'granted') {
    await done();
    return { result: answer.result, error: answer.error };
  }
  // During onboarding even the account may not have reached this indexer yet.
  const check = await checkGrantAnswer({ ...input, options }, pending.asked, answer).catch(
    (error: unknown) => {
      if (error instanceof AccountMissingError) throw refuse('not-indexed');
      throw error;
    },
  );
  if (!check.ok) {
    if (check.reason !== 'not-indexed') await done();
    throw refuse(check.reason);
  }
  await done();
  return {
    result: 'granted',
    grant: {
      ...check.grant,
      publicKey: swapPointEndian(pending.asked.publicKey),
      sealedKey: pending.sealedKey,
    },
  };
}

/**
 * The grant key of `grant`, for a spend. Each call opens the secret under the device key and
 * drops it after use. A missing device key rejects with `RangeError`.
 */
export function grantKey(
  platform: Pick<Platform, 'deviceKeys'>,
  grant: Pick<ConnectedGrant, 'publicKey' | 'sealedKey'>,
): KeyProvider & { readonly scheme: 'jubjub' } {
  const publicKey = grant.publicKey.slice();
  const sealedKey = grant.sealedKey.slice();
  return {
    scheme: 'jubjub',
    publicKey: () => Promise.resolve(publicKey.slice()),
    sign: async (challenge, options) => {
      const device = await platform.deviceKeys?.get(DEVICE_KEY);
      if (device === undefined) throw new RangeError('The device key of this grant is gone.');
      const algorithm = {
        name: 'AES-GCM',
        iv: sealedKey.subarray(0, IV_LENGTH),
        additionalData: swapPointEndian(publicKey),
      } as const;
      const secretKey = new Uint8Array(
        await crypto.subtle.decrypt(algorithm, device, sealedKey.subarray(IV_LENGTH)),
      );
      try {
        return await createSoftwareKeyProvider({ scheme: 'jubjub', secretKey }).sign(
          challenge,
          options,
        );
      } finally {
        secretKey.fill(0);
      }
    },
  };
}
