import {
  PassportError,
  ascii,
  be32,
  createSoftwareKeyProvider,
  fromHex,
  grantCommitments,
  grantOriginHash,
  grantScopeArguments,
  jubjubDigestSign,
  jubjubWireKey,
  p256KeyFromSpki,
  randomJubjubScalar,
  sameBytes,
  toHex,
  type ContractAddress,
  type DeviceKey,
  type GrantScopeArguments,
  type Indexer,
  type KeyProvider,
  type LocalStore,
  type Platform,
  type PlatformLock,
} from '@midnight-ntwrk/mn-passport-core';
import {
  readGrant,
  type AccountLedgerOf,
  type GrantRecord,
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
  webauthnGrantProof,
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
   * Without `deviceKeys` the request throws before any prompt. Without `lock`, two first requests
   * in two tabs can each make a device key, and a grant sealed under the lost key never signs.
   */
  readonly platform: Pick<Platform, 'randomBytes' | 'store' | 'webauthn' | 'deviceKeys' | 'lock'>;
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

/** The compiled ACC module parts that the check of an answer runs. */
export interface GrantCheckModule {
  readonly ledger: AccountLedgerOf;
  readonly pureCircuits: {
    derive_grant_id_with_jubjub(
      self: { readonly bytes: Uint8Array },
      pk: { readonly x: bigint; readonly y: bigint },
      originHash: Uint8Array,
      slot: bigint,
    ): Uint8Array;
  };
}

export interface GrantReceiveInput {
  readonly store: LocalStore;
  readonly module: GrantCheckModule;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  /** `Platform.lock`. Without it, two tabs that receive one answer can both get the grant. */
  readonly lock?: PlatformLock;
}

/** What the dApp keeps to spend. `grantKey` signs with it on this origin only. */
export interface ConnectedGrant {
  readonly address: ContractAddress;
  readonly grantId: Uint8Array;
  readonly originHash: Uint8Array;
  readonly slot: number;
  readonly opening: {
    readonly salt: Uint8Array;
    readonly scope: GrantScopeArguments;
    /** Update it after each spend. */
    readonly spent: bigint;
  };
  /** The approved scope, which can be narrower than the request. */
  readonly scope: GrantScope;
  /** The grant key, x and y, each 32 bytes big-endian. */
  readonly publicKey: Uint8Array;
  /** The secret under this origin's device key. Useless without that key. */
  readonly sealedKey: Uint8Array;
  readonly record: GrantRecord;
}

export type GrantAnswer =
  | { readonly result: 'granted'; readonly grant: ConnectedGrant }
  /** `error` is a MIP code, such as `access_denied`. */
  | { readonly result: 'denied' | 'error'; readonly error: string };

/**
 * `state`: no request of this browser waits for the answer. `answer`: the issuer, chain,
 * account, or scope differs from the request. `not-indexed`: the chain has no record yet; try the
 * same fragment again later. The other reasons are evidence against the authorizer: do not use
 * the key, and ask the user to revoke from another device.
 */
export type GrantAnswerRefusal =
  'malformed' | 'state' | 'answer' | 'grant-id' | 'not-indexed' | 'not-live' | 'opening';

export class GrantAnswerError extends PassportError {
  readonly _tag = 'GrantAnswerError';
  readonly code = 'GRANT_ANSWER_REFUSED';
  readonly reason: GrantAnswerRefusal;

  constructor(reason: GrantAnswerRefusal) {
    super(`The grant answer was refused (${reason}).`);
    this.name = 'GrantAnswerError';
    this.reason = reason;
  }
}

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

const COMPANION_KEY = 'passport:connect:companion:v1';
const DEVICE_KEY = 'grant-keys';
const IV_LENGTH = 12;
const pendingKey = (state: string) => `passport:connect:pending:v1:${state}`;
const noLock: PlatformLock = (_name, fn) => fn();
const text = (bytes: Uint8Array) => String.fromCharCode(...bytes);
// The host of a web origin with no path. The authorizer checks the full form.
const ORIGIN = /^https?:\/\/([a-z0-9.-]+)(?::\d{1,5})?$/;
// The wire form of a point: each coordinate 32 bytes little-endian. The same swap undoes it.
const wireOf = (bigEndianKey: Uint8Array) =>
  Uint8Array.from([...bigEndianKey.slice(0, 32).reverse(), ...bigEndianKey.slice(32).reverse()]);
const littleEndian = (bytes: Uint8Array) =>
  bytes.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);

async function readJson(store: LocalStore, key: string): Promise<unknown> {
  const bytes = await store.get(key);
  // Our own entry, so a bad one is a bug: let the parse throw.
  return bytes === undefined ? undefined : JSON.parse(text(bytes));
}

/** Our own entry, so a bad one is a bug and throws. */
function readPending(value: unknown) {
  if (value === undefined) return undefined;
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
  const sealedKey = typeof hex === 'string' ? fromHex(hex) : undefined;
  if (
    // The v1 seal holds the IV, a 32-byte scalar and the AES-GCM tag.
    sealedKey?.length !== IV_LENGTH + 32 + 16 ||
    typeof authorizer !== 'string' ||
    typeof chain !== 'string' ||
    typeof origin !== 'string' ||
    (account !== undefined && typeof account !== 'string') ||
    typeof pk !== 'string' ||
    fromHex(pk)?.length !== 64
  ) {
    throw bad();
  }
  return {
    sealedKey,
    authorizer,
    chain,
    origin,
    ...(account === undefined ? {} : { account }),
    pk,
    grant,
  };
}

/** The companion passkey on the dApp origin. The first call creates it, with its own prompt. */
async function companion(
  platform: GrantRequestInput['platform'],
  rpId: string,
): Promise<{ readonly id: Uint8Array; readonly pk: string }> {
  const webauthn = platform.webauthn;
  if (webauthn === undefined) throw new TypeError('A grant request needs WebAuthn.');
  const stored = await readJson(platform.store, COMPANION_KEY);
  if (typeof stored === 'object' && stored !== null && 'id' in stored && 'pk' in stored) {
    const id = typeof stored.id === 'string' ? fromHex(stored.id) : undefined;
    if (id !== undefined && typeof stored.pk === 'string') return { id, pk: stored.pk };
  }
  const created = await webauthn.create({
    rp: { id: rpId, name: rpId },
    user: { id: platform.randomBytes(16), name: 'passport-grant', displayName: 'Passport grant' },
    challenge: platform.randomBytes(32),
  });
  if (created.publicKey === undefined) throw new TypeError('The passkey gave no public key.');
  const pk = toHex(wireOf(p256KeyFromSpki(created.publicKey)));
  const entry = { id: toHex(created.credentialId), pk };
  await platform.store.set(COMPANION_KEY, ascii(JSON.stringify(entry)));
  return { id: created.credentialId, pk };
}

/**
 * Makes a JubJub grant key, signs the request with it and with the companion passkey, and keeps
 * the key in the store, sealed under a device key that cannot leave Web Crypto. Gives the
 * authorizer URL to navigate to. Prompts once, or twice on the first request of this origin. The
 * authorizer refuses a navigation that sends no referrer. Under a `no-referrer` or `same-origin`
 * page policy, navigate with a link that has `referrerpolicy="origin"`.
 */
export async function requestGrant(input: GrantRequestInput): Promise<string> {
  const { platform, origin, now } = input;
  const host = ORIGIN.exec(origin)?.[1];
  if (host === undefined) throw new RangeError('origin must be a web origin.');
  const { deviceKeys, webauthn } = platform;
  if (deviceKeys === undefined) throw new TypeError('A grant request needs device keys.');
  if (webauthn === undefined) throw new TypeError('A grant request needs WebAuthn.');
  const passkey = await companion(platform, host);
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
    const assertion = await webauthn.get({
      rpId: host,
      challenge: digest,
      allowCredentialIds: [passkey.id],
    });
    const proof = encodeGrantProof({
      ...webauthnGrantProof(assertion),
      credential_pk: passkey.pk,
      key_signature: keySignature,
    });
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

/** `returned` equals `asked` or narrows it. */
function narrows(asked: GrantScope, returned: GrantScope): boolean {
  if (returned.read && !asked.read) return false;
  if (!returned.operations.every((op) => (asked.operations as readonly string[]).includes(op))) {
    return false;
  }
  const a = asked.bounds;
  const r = returned.bounds;
  if (r === undefined) return true;
  if (a === undefined) return false;
  const pinned = <T>(want: T | null, got: T | null, same: (x: T, y: T) => boolean) =>
    want === null || (got !== null && same(want, got));
  return (
    r.color === a.color &&
    r.perCallCap <= a.perCallCap &&
    r.cap <= a.cap &&
    r.maxCoinValue <= a.maxCoinValue &&
    pinned(a.expiresAt, r.expiresAt, (x, y) => y <= x) &&
    pinned(a.recipient, r.recipient, (x, y) => x.kind === y.kind && x.value === y.value) &&
    // A caller pin must stay the same pin.
    pinned(a.caller, r.caller, (x, y) => x === y)
  );
}

/**
 * Checks the answer in the return fragment against the request and against the chain: the
 * redirect gives only the salt and the scope, and the record must open under them. A refused
 * answer throws `GrantAnswerError`. The pending request is used once, except when the chain read
 * fails or holds no record yet, so the same fragment can be checked again.
 */
export async function receiveGrant(
  input: GrantReceiveInput,
  fragment: string,
): Promise<GrantAnswer> {
  const answer = readGrantResponse(fragment);
  if (answer === undefined) throw new GrantAnswerError('malformed');
  const lock = input.lock ?? noLock;
  // The pending read and its delete are one step, so a second tab finds no request.
  return lock(`mn-passport:connect:pending:${answer.state}`, () => receiveUnlocked(input, answer));
}

async function receiveUnlocked(
  input: GrantReceiveInput,
  answer: BrowserGrantResponse,
): Promise<GrantAnswer> {
  const refuse = (reason: GrantAnswerRefusal) => new GrantAnswerError(reason);
  const key = pendingKey(answer.state);
  const pending = readPending(await readJson(input.store, key));
  if (pending === undefined) throw refuse('state');
  const asked = readRequestedGrants([pending.grant]);
  if (typeof asked === 'string' || asked[0] === undefined)
    throw new TypeError('Bad pending grant.');
  const done = () => input.store.delete(key);
  if (answer.iss !== pending.authorizer) {
    await done();
    throw refuse('answer');
  }
  if (answer.result !== 'granted') {
    await done();
    return { result: answer.result, error: answer.error };
  }
  const fail = async (reason: GrantAnswerRefusal) => {
    await done();
    return refuse(reason);
  };
  const { scope } = answer.grant;
  if (
    answer.chain !== pending.chain ||
    (pending.account !== undefined && answer.account !== pending.account) ||
    answer.grant.slot !== 0 ||
    !narrows(asked[0].scope, scope)
  ) {
    throw await fail('answer');
  }
  const address = answer.account;
  const pk = fromHex(pending.pk) ?? new Uint8Array(64);
  const originHash = grantOriginHash(pending.origin);
  const grantId = input.module.pureCircuits.derive_grant_id_with_jubjub(
    { bytes: fromHex(address) ?? new Uint8Array(32) },
    { x: littleEndian(pk.subarray(0, 32)), y: littleEndian(pk.subarray(32)) },
    originHash,
    0n,
  );
  if (toHex(grantId) !== answer.grant_id) throw await fail('grant-id');
  // Not caught: a failed read keeps the pending request for another try.
  const read = await readGrant({ module: input.module, indexer: input.indexer, address }, grantId);
  // The authorizer's indexer can be ahead of this one.
  if (read === undefined) throw refuse('not-indexed');
  if (read.status !== 'live') throw await fail('not-live');
  const salt = fromHex(answer.scope_salt) ?? new Uint8Array(32);
  const zero = new Uint8Array(32);
  const binding = { rpIdHash: zero, readPkHash: zero };
  const commits = grantCommitments(salt, scope, binding);
  const args = grantScopeArguments(scope, binding);
  const { record } = read;
  const [unshielded, shielded, toContract, reads, , , , , perCall, cap, expires] = args;
  const r = record.scope;
  if (
    !sameBytes(commits.objectCommit, r.object_commit) ||
    !sameBytes(commits.rpCommit, r.rp_commit) ||
    !sameBytes(commits.callerCommit, r.caller_commit) ||
    !sameBytes(commits.spentCommit, record.spent_commit) ||
    unshielded !== r.op_withdraw_unshielded ||
    shielded !== r.op_withdraw_shielded ||
    toContract !== r.op_withdraw_shielded_to_contract ||
    reads !== r.read ||
    perCall !== r.per_call_cap ||
    cap !== r.cap ||
    expires !== r.expires_at
  ) {
    throw await fail('opening');
  }
  await done();
  return {
    result: 'granted',
    grant: {
      address,
      grantId,
      originHash,
      slot: 0,
      opening: { salt, scope: args, spent: 0n },
      scope,
      publicKey: wireOf(pk),
      sealedKey: pending.sealedKey,
      record,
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
        additionalData: wireOf(publicKey),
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
