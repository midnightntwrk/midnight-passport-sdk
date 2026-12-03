import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import {
  be32,
  checkBrowserGrantRequest,
  createSoftwareKeyProvider,
  grantCommitments,
  grantOriginHash,
  grantScopeArguments,
  jubjubWireKey,
  littleEndian,
  processLock,
  randomJubjubScalar,
  webauthnClientData,
  type WebAuthn,
} from '@midnight-ntwrk/mn-passport-core';
import type { GrantRecord } from '@midnight-ntwrk/mn-passport-core/chain';
import {
  createStubChain,
  createStubIndexer,
  createStubPlatform,
} from '@midnight-ntwrk/mn-passport-dev';
import {
  grantResponseUrl,
  readGrantFragment,
  type BrowserGrantResponse,
  type GrantScope,
} from '@midnight-ntwrk/mn-passport-protocol';
import {
  GrantAnswerError,
  grantKey,
  receiveGrant,
  requestGrant,
  type GrantAnswerRefusal,
  type GrantCheckModule,
  type GrantRequestInput,
} from '@midnight-ntwrk/mn-passport-connect';

const ORIGIN = 'https://bank.example';
const AUTHORIZER = 'https://passport.example';
const ACCOUNT = 'ac'.repeat(32);
const NOW = 1_790_000_000;
const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
};
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const asked: GrantScope = {
  operations: ['withdraw_unshielded'],
  read: false,
  bounds: {
    color: '00'.repeat(32),
    perCallCap: 100n,
    cap: 1000n,
    maxCoinValue: 100n,
    expiresAt: NOW + 86_400,
    recipient: null,
    caller: null,
  },
};

/** A store and device keys in memory. */
function memory() {
  const { store, deviceKeys } = createStubPlatform({ deviceKeys: true });
  return { store, deviceKeys: deviceKeys ?? assert.fail() };
}

/** One P-256 passkey on `ORIGIN`. It counts its prompts. */
function authenticator() {
  let key: KeyObject | undefined;
  const counts = { prompts: 0 };
  const webauthn: WebAuthn = {
    create: async () => {
      counts.prompts++;
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      key = pair.privateKey;
      const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
      return {
        credentialId: new Uint8Array(16).fill(7),
        clientDataJSON: new Uint8Array(),
        attestationObject: new Uint8Array(),
        publicKey: new Uint8Array(spki),
        prf: undefined,
        userVerified: true,
      };
    },
    get: async (options) => {
      counts.prompts++;
      assert.ok(key, 'no passkey yet');
      const authenticatorData = Uint8Array.from([
        ...sha256(Buffer.from(options.rpId)),
        5,
        0,
        0,
        0,
        counts.prompts,
      ]);
      const clientDataJSON = webauthnClientData(options.challenge, ORIGIN, false);
      const message = Uint8Array.from([...authenticatorData, ...sha256(clientDataJSON)]);
      return {
        credentialId: new Uint8Array(16).fill(7),
        clientDataJSON,
        authenticatorData,
        signature: new Uint8Array(sign('sha256', message, { key, dsaEncoding: 'der' })),
        userHandle: undefined,
        prf: undefined,
        userVerified: true,
      };
    },
  };
  return { webauthn, counts };
}

// A stand-in for the circuit: any function of every input does.
const module = (stored: () => GrantRecord | undefined): GrantCheckModule => ({
  ledger: () => ({
    enc_key: new Uint8Array(32),
    auth_nonce: 0n,
    inbox_count: 0n,
    inbox: { member: () => false, lookup: () => assert.fail() },
    device_epoch: 0n,
    grant_generation: 0n,
    grants: {
      member: () => stored() !== undefined,
      lookup: () => stored() ?? assert.fail(),
    },
  }),
  pureCircuits: {
    derive_grant_id_with_jubjub: (self, pk, originHash, slot) =>
      sha256(self.bytes, Buffer.from(`${pk.x}:${pk.y}:${slot}`), originHash),
  },
});

const chain = createStubChain();
chain.setContract(ACCOUNT, new ContractState().serialize());
const indexer = createStubIndexer(chain);

/** The record that `issue_grant` stores for `scope` under `salt`. */
function recordOf(salt: Uint8Array, scope: GrantScope): GrantRecord {
  const zero = new Uint8Array(32);
  const binding = { rpIdHash: zero, readPkHash: zero };
  const c = grantCommitments(salt, scope, binding);
  const [u, s, sc, read, , , , , perCall, cap, expires] = grantScopeArguments(scope, binding);
  return {
    epoch: 0n,
    gen: 0n,
    issued_at: 1n,
    nonce: 0n,
    spent_commit: c.spentCommit,
    window_start: 0n,
    window_spent: 0n,
    active: true,
    scope: {
      op_withdraw_unshielded: u,
      op_withdraw_shielded: s,
      op_withdraw_shielded_to_contract: sc,
      read,
      object_commit: c.objectCommit,
      per_call_cap: perCall,
      cap,
      expires_at: expires,
      rp_commit: c.rpCommit,
      read_pk_hash: zero,
      window_len: 0n,
      window_cap: 0n,
      caller_commit: c.callerCommit,
    },
  };
}

/**
 * Runs the dApp side to the redirect, checks the request as the authorizer does, and gives an
 * answer that `change` can alter. `record` is what the chain holds.
 */
async function ceremony(
  change: {
    answer?: (granted: BrowserGrantResponse & { result: 'granted' }) => BrowserGrantResponse;
    record?: (record: GrantRecord) => GrantRecord | undefined;
  } = {},
) {
  const { store, deviceKeys } = memory();
  const { webauthn, counts } = authenticator();
  // The 64-byte draws hold the source of the grant secret, so a test can find it.
  const draws: Uint8Array[] = [];
  const random = (n: number) => {
    const bytes = new Uint8Array(randomBytes(n));
    if (n === 64) draws.push(bytes);
    return bytes;
  };
  const platform = { randomBytes: random, store, webauthn, deviceKeys };
  const url = await requestOn(platform);
  const sent = readGrantFragment(new URL(url).hash) ?? assert.fail('no request in the URL');
  const checked = checkBrowserGrantRequest(sent.request, sent.proof, NOW, `${ORIGIN}/`);
  assert.ok(checked.ok, checked.ok ? '' : checked.error);
  const { request } = checked;
  const salt = new Uint8Array(randomBytes(32));
  const [grant] = request.grants;
  assert.ok(grant);
  const wire = Buffer.from(request.grantee.pk, 'hex');
  const grantId = module(() => undefined).pureCircuits.derive_grant_id_with_jubjub(
    { bytes: Buffer.from(ACCOUNT, 'hex') },
    { x: littleEndian(wire.subarray(0, 32)), y: littleEndian(wire.subarray(32)) },
    grantOriginHash(ORIGIN),
    0n,
  );
  const granted = {
    state: request.state,
    iss: AUTHORIZER,
    result: 'granted',
    chain: request.chain,
    account: ACCOUNT,
    grant_id: hex(grantId),
    scope_salt: hex(salt),
    grant,
  } as const;
  const answer = change.answer?.(granted) ?? granted;
  const issued = recordOf(salt, grant.scope);
  const stored = change.record ? change.record(issued) : issued;
  const input = { store, module: module(() => stored), indexer };
  const fragment = new URL(grantResponseUrl(`${ORIGIN}/cb`, answer)).hash;
  return { input, fragment, store, counts, platform, request, issued, draws };
}

const refusalOf = async (run: Awaited<ReturnType<typeof ceremony>>) => {
  try {
    await receiveGrant(run.input, run.fragment);
  } catch (error) {
    return (error as { reason?: GrantAnswerRefusal }).reason;
  }
  return 'accepted';
};

test('a grant comes back live and opens under its salt, after 2 prompts on a first connect', async () => {
  const run = await ceremony();
  assert.equal(run.counts.prompts, 2);
  const answer = await receiveGrant(run.input, run.fragment);
  assert.ok(answer.result === 'granted');
  const { grant } = answer;
  assert.equal(grant.address, ACCOUNT);
  assert.equal(grant.opening.spent, 0n);
  assert.deepEqual(grant.scope, asked);
  // The pending request is used once.
  assert.equal(await refusalOf(run), 'state');
});

test('a malformed seal does not consume a pending v1 request', async () => {
  const run = await ceremony();
  const key = `passport:connect:pending:v1:${run.request.state}`;
  const original = (await run.store.get(key)) ?? assert.fail();
  const pending = JSON.parse(Buffer.from(original).toString()) as Record<string, unknown>;
  for (const sealedKey of ['', 'ff', 'zz'.repeat(60)]) {
    const corrupt = Buffer.from(JSON.stringify({ ...pending, sealedKey }));
    await run.store.set(key, corrupt);
    await assert.rejects(receiveGrant(run.input, run.fragment), /Bad pending grant request/);
    assert.deepEqual(await run.store.get(key), corrupt);
  }
  await run.store.set(key, original);
  assert.equal((await receiveGrant(run.input, run.fragment)).result, 'granted');
});

test('the grant secret is in no store entry and not in the held grant', async () => {
  const run = await ceremony();
  const secret =
    run.draws
      .map((draw) => be32(randomJubjubScalar(() => draw)))
      .find((s) => hex(jubjubWireKey(s)) === run.request.grantee.pk) ??
    assert.fail('no draw gives the grantee key');
  const holds = (bytes: Uint8Array) => {
    const buffer = Buffer.from(bytes);
    return buffer.includes(Buffer.from(secret)) || buffer.toString('latin1').includes(hex(secret));
  };
  for (const key of await run.store.keys()) {
    assert.ok(!holds((await run.store.get(key)) ?? assert.fail()), key);
  }
  const answer = await receiveGrant(run.input, run.fragment);
  assert.ok(answer.result === 'granted');
  for (const [name, value] of Object.entries(answer.grant)) {
    if (value instanceof Uint8Array) assert.ok(!holds(value), name);
  }
  // The seal opens again: a signature needs the secret.
  const key = grantKey(run.platform, answer.grant);
  const plain = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey: secret });
  assert.deepEqual(await key.publicKey(), await plain.publicKey());
  const challenge = { authNonce: 0n, bind: () => ({ bytes: new Uint8Array(32), grindNonce: 0n }) };
  assert.equal((await key.sign(challenge)).scheme, 'jubjub');
});

test('two tabs that receive one answer at once under the platform lock: one gets the grant', async () => {
  const run = await ceremony();
  const input = { ...run.input, lock: processLock() };
  const results = await Promise.allSettled([
    receiveGrant(input, run.fragment),
    receiveGrant(input, run.fragment),
  ]);
  const outcomes = results.map((r) =>
    r.status === 'fulfilled'
      ? r.value.result
      : r.reason instanceof GrantAnswerError && r.reason.reason,
  );
  assert.deepEqual(outcomes, ['granted', 'state']);
});

const requestOn = (platform: GrantRequestInput['platform']) =>
  requestGrant({
    platform,
    origin: ORIGIN,
    redirectUri: `${ORIGIN}/cb`,
    authorizer: AUTHORIZER,
    chain: 'midnight:undeployed',
    account: ACCOUNT,
    scope: asked,
    now: NOW,
  });

test('two first requests at once under the platform lock seal under one device key', async () => {
  const platform = {
    randomBytes: (n: number) => new Uint8Array(randomBytes(n)),
    ...memory(),
    webauthn: authenticator().webauthn,
    lock: processLock(),
  };
  await Promise.all([requestOn(platform), requestOn(platform)]);
  const keys = (await platform.store.keys()).filter((key) =>
    key.startsWith('passport:connect:pending:'),
  );
  const pending = await Promise.all(
    keys.map(async (key) => {
      const bytes = (await platform.store.get(key)) ?? assert.fail();
      return JSON.parse(Buffer.from(bytes).toString()) as Record<string, string>;
    }),
  );
  assert.equal(pending.length, 2);
  const challenge = { authNonce: 0n, bind: () => ({ bytes: new Uint8Array(32), grindNonce: 0n }) };
  for (const entry of pending) {
    const wire = Buffer.from(entry.pk ?? '', 'hex');
    const publicKey = Uint8Array.from([
      ...wire.subarray(0, 32).reverse(),
      ...wire.subarray(32).reverse(),
    ]);
    const sealedKey = Uint8Array.from(Buffer.from(entry.sealedKey ?? '', 'hex'));
    await grantKey(platform, { publicKey, sealedKey }).sign(challenge);
  }
});

test('a request that fails after the secret exists zeroes the secret', async () => {
  let draws = 0;
  // The second 64-byte draw is the nonce of the request signature.
  const random = (n: number) => {
    if (n === 64 && ++draws === 2) throw new Error('random failed');
    return new Uint8Array(randomBytes(n));
  };
  let plain: Uint8Array | undefined;
  // Made before the swap, so the device keys stay real.
  const kept = memory();
  const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto') ?? assert.fail();
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: {
      subtle: {
        encrypt: (_algorithm: unknown, _key: unknown, data: Uint8Array) => {
          plain = data;
          return Promise.resolve(new ArrayBuffer(48));
        },
      },
    },
  });
  try {
    const platform = {
      randomBytes: random,
      ...kept,
      webauthn: authenticator().webauthn,
    };
    await assert.rejects(requestOn(platform), /random failed/);
  } finally {
    Object.defineProperty(globalThis, 'crypto', real);
  }
  assert.ok(plain?.every((byte) => byte === 0));
});

test('a later request reuses the companion passkey: 1 prompt', async () => {
  const run = await ceremony();
  await requestGrant({
    platform: run.platform,
    origin: ORIGIN,
    redirectUri: `${ORIGIN}/cb`,
    authorizer: AUTHORIZER,
    chain: 'midnight:undeployed',
    scope: asked,
    now: NOW,
  });
  assert.equal(run.counts.prompts, 3);
});

test('each mismatch between the answer, the request, and the chain refuses the grant', async () => {
  const wider = (g: BrowserGrantResponse & { result: 'granted' }) => ({
    ...g,
    grant: { ...g.grant, scope: { ...asked, bounds: { ...asked.bounds, cap: 1001n } } },
  });
  const cases: [string, Parameters<typeof ceremony>[0], GrantAnswerRefusal][] = [
    ['another state', { answer: (g) => ({ ...g, state: 'B'.repeat(22) }) }, 'state'],
    ['another issuer', { answer: (g) => ({ ...g, iss: 'https://evil.example' }) }, 'answer'],
    ['another account', { answer: (g) => ({ ...g, account: 'ad'.repeat(32) }) }, 'answer'],
    ['a widened cap', { answer: wider }, 'answer'],
    ['another key grant id', { answer: (g) => ({ ...g, grant_id: 'ee'.repeat(32) }) }, 'grant-id'],
    ['a revoked record', { record: (r) => ({ ...r, active: false }) }, 'not-live'],
    ['another salt', { answer: (g) => ({ ...g, scope_salt: 'ff'.repeat(32) }) }, 'opening'],
    [
      'a record with a higher cap',
      { record: (r) => ({ ...r, scope: { ...r.scope, cap: 2000n } }) },
      'opening',
    ],
  ];
  for (const [name, change, reason] of cases) {
    assert.equal(await refusalOf(await ceremony(change)), reason, name);
  }
});

test('a declined request returns its error code and ends the pending request', async () => {
  const run = await ceremony({
    answer: (g) => ({ state: g.state, iss: g.iss, result: 'denied', error: 'access_denied' }),
  });
  assert.deepEqual(await receiveGrant(run.input, run.fragment), {
    result: 'denied',
    error: 'access_denied',
  });
  assert.equal(await refusalOf(run), 'state');
});

test('a failed chain read keeps the pending request, so the same answer can be checked again', async () => {
  const run = await ceremony();
  const down = { ...run.input, indexer: { callInputs: () => Promise.reject(new Error('down')) } };
  await assert.rejects(receiveGrant(down, run.fragment), /down/);
  assert.equal((await receiveGrant(run.input, run.fragment)).result, 'granted');
});

test('a record that is not indexed yet keeps the pending request, so a later try succeeds', async () => {
  const run = await ceremony({ record: () => undefined });
  assert.equal(await refusalOf(run), 'not-indexed');
  const later = { ...run.input, module: module(() => run.issued) };
  assert.equal((await receiveGrant(later, run.fragment)).result, 'granted');
});
