import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  CancelledError,
  be32,
  checkBrowserGrantRequest,
  createSoftwareKeyProvider,
  grantCommitments,
  grantOriginHash,
  grantSpentCommit,
  grantScopeArguments,
  jubjubWireKey,
  littleEndian,
  processLock,
  randomJubjubScalar,
} from '@midnight-ntwrk/mn-passport-core';
import type { GrantRecord } from '@midnight-ntwrk/mn-passport-core/chain';
import {
  createStubChain,
  createStubGrantModule,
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
  connect,
  resumeConnection,
  GrantAnswerError,
  grantKey,
  receiveGrant,
  reconcileGrantWithdrawal,
  requestGrant,
  type GrantAnswerRefusal,
  type GrantRequestInput,
} from '@midnight-ntwrk/mn-passport-connect';

const ORIGIN = 'https://bank.example';
const AUTHORIZER = 'https://passport.example';
const ACCOUNT = 'ac'.repeat(32);
const NOW = 1_790_000_000;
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
  return { store, deviceKeys: deviceKeys ?? assert.fail(), lock: processLock() };
}

const module = createStubGrantModule;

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
  shared = memory(),
) {
  const { store, lock } = shared;
  // The 64-byte draws hold the source of the grant secret, so a test can find it.
  const draws: Uint8Array[] = [];
  const random = (n: number) => {
    const bytes = new Uint8Array(randomBytes(n));
    if (n === 64) draws.push(bytes);
    return bytes;
  };
  const platform = { ...shared, randomBytes: random };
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
  const input = { store, lock, module: module(() => stored), indexer };
  const fragment = new URL(grantResponseUrl(`${ORIGIN}/cb`, answer)).hash;
  return { input, fragment, store, platform, request, issued, draws };
}

const refusalOf = async (run: Awaited<ReturnType<typeof ceremony>>) => {
  try {
    await receiveGrant(run.input, run.fragment);
  } catch (error) {
    return (error as { reason?: GrantAnswerRefusal }).reason;
  }
  return 'accepted';
};

test('a grant comes back live and opens under its salt', async () => {
  const run = await ceremony();
  const answer = await receiveGrant(run.input, run.fragment);
  assert.ok(answer.result === 'granted');
  const { grant } = answer;
  assert.equal(grant.address, ACCOUNT);
  assert.equal(grant.opening.spent, 0n);
  assert.deepEqual(grant.scope, asked);
  // The pending request is used once.
  assert.equal(await refusalOf(run), 'state');
});

test('connect reuses the issued grant only for the matching account, opening and lifetime', async () => {
  const run = await ceremony();
  const answer = await receiveGrant(run.input, run.fragment);
  assert.ok(answer.result === 'granted');
  const { grant } = answer;
  const at = (now?: number) => ({
    callInputs: indexer.callInputs.bind(indexer),
    latestBlockTime: async () => now,
  });
  const request = requestInput(run.platform);
  const saved = { module: run.input.module, grant, indexer: at(NOW * 1000) };
  const resume = (changes: Partial<Parameters<typeof resumeConnection>[0]>) =>
    resumeConnection({ ...request, ...saved, ...changes }).then((result) => result.state);
  const open = (changes: Partial<typeof saved>) =>
    connect({ ...request, saved: { ...saved, ...changes } }).then((result) => result.state);
  const revoked = module(() => ({ ...run.issued, active: false }));
  assert.deepEqual(await connect({ ...request, saved }), { state: 'live', grant });
  assert.equal(await open({ grant: { ...grant, pending: [1n] } }), 'pending');
  assert.equal(await open({ indexer: at() }), 'unknown');
  assert.equal(await open({ module: revoked }), 'redirect');
  assert.equal((await connect(request)).state, 'redirect');
  assert.equal(await resume({ account: 'ab'.repeat(32) }), 'other-account');
  assert.equal(await resume({ platform: memory() }), 'gone');
  assert.equal(await resume({ origin: AUTHORIZER }), 'gone');
  assert.equal(await resume({ indexer: at((NOW + 86400) * 1000) }), 'expired');
  const spent = run.issued.scope.cap;
  const full = module(() => ({
    ...run.issued,
    spent_commit: grantSpentCommit(grant.opening.salt, spent),
  }));
  assert.equal(
    await resume({ module: full, grant: { ...grant, opening: { ...grant.opening, spent } } }),
    'full',
  );
  assert.equal(await resume({ module: revoked }), 'revoked');
  assert.equal(
    await resume({ grant: { ...grant, opening: { ...grant.opening, spent: 1n } } }),
    'stale',
  );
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
  const saved = structuredClone({
    ...answer.grant,
    pending: [1n],
    withdrawal: { id: 'payment', attempts: [{ id: 'tx', deadline: 1 }] },
  });
  const result = await reconcileGrantWithdrawal(
    {
      transaction: async () => undefined,
      latestBlockTime: async () => 2,
    },
    saved,
  );
  assert.equal(result.grant.withdrawal, undefined);
  const key = grantKey(run.platform, result.grant);
  const plain = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey: secret });
  assert.deepEqual(await key.publicKey(), await plain.publicKey());
  const challenge = { authNonce: 0n, bind: () => ({ bytes: new Uint8Array(32), grindNonce: 0n }) };
  assert.equal((await key.sign(challenge)).scheme, 'jubjub');
});

test('two tabs that receive one answer at once under the platform lock: one gets the grant', async () => {
  const run = await ceremony();
  const { input } = run;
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

const requestInput = (platform: GrantRequestInput['platform']) => ({
  platform,
  origin: ORIGIN,
  redirectUri: `${ORIGIN}/cb`,
  authorizer: AUTHORIZER,
  chain: 'midnight:undeployed',
  account: ACCOUNT,
  scope: asked,
  now: NOW,
});

const requestOn = (platform: GrantRequestInput['platform']) => requestGrant(requestInput(platform));

test('two first requests at once under the platform lock seal under one device key', async () => {
  const shared = memory();
  const tabs = await Promise.all([ceremony({}, shared), ceremony({}, shared)]);
  const challenge = { authNonce: 0n, bind: () => ({ bytes: new Uint8Array(32), grindNonce: 0n }) };
  for (const { input, fragment, platform } of tabs) {
    const answer = await receiveGrant(input, fragment);
    assert.ok(answer.result === 'granted');
    await grantKey(platform, answer.grant).sign(challenge);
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
    };
    await assert.rejects(requestOn(platform), /random failed/);
  } finally {
    Object.defineProperty(globalThis, 'crypto', real);
  }
  assert.ok(plain?.every((byte) => byte === 0));
});

// The checks of the answer against the chain are core's. These are the ones connect wires.
test('an answer for another state, issuer, or account refuses the grant', async () => {
  const cases: [string, Parameters<typeof ceremony>[0], GrantAnswerRefusal][] = [
    ['another state', { answer: (g) => ({ ...g, state: 'B'.repeat(22) }) }, 'state'],
    ['another issuer', { answer: (g) => ({ ...g, iss: 'https://evil.example' }) }, 'answer'],
    ['another account', { answer: (g) => ({ ...g, account: 'ad'.repeat(32) }) }, 'answer'],
  ];
  for (const [name, change, reason] of cases) {
    assert.equal(await refusalOf(await ceremony(change)), reason, name);
  }
});

test('a declined request returns its error code and ends the pending request', async () => {
  const run = await ceremony({
    answer: (g) => ({ state: g.state, iss: g.iss, result: 'denied', error: 'access_denied' }),
  });
  await assert.rejects(
    receiveGrant(run.input, run.fragment, { signal: AbortSignal.abort() }),
    CancelledError,
  );
  assert.deepEqual(await receiveGrant(run.input, run.fragment), {
    result: 'denied',
    error: 'access_denied',
  });
  assert.equal(await refusalOf(run), 'state');
});

test('a failed or cancelled chain read keeps the request even if the indexer returns a result', async () => {
  const run = await ceremony();
  const down = { ...run.input, indexer: { callInputs: () => Promise.reject(new Error('down')) } };
  await assert.rejects(receiveGrant(down, run.fragment), /down/);
  const stop = new AbortController();
  const late = {
    async callInputs(address: string) {
      const inputs = await indexer.callInputs(address);
      stop.abort();
      return inputs;
    },
  };
  await assert.rejects(
    receiveGrant({ ...run.input, indexer: late }, run.fragment, { signal: stop.signal }),
    CancelledError,
  );
  assert.equal((await receiveGrant(run.input, run.fragment)).result, 'granted');
});

/**
 * Runs `work` under fake timers, moving the clock 1 s at a time, and gives its outcome. Work that
 * has not settled after 600 s is aborted, so a wait with no bound fails and does not hang.
 */
async function underFakeTimers<A>(
  t: TestContext,
  work: (signal: AbortSignal) => Promise<A>,
  each: (seconds: number) => void = () => undefined,
) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = new AbortController();
  let outcome: { value: A } | { error: unknown } | undefined;
  work(stop.signal).then(
    (value) => (outcome = { value }),
    (error: unknown) => (outcome = { error }),
  );
  let seconds = 0;
  for (; outcome === undefined && seconds < 600; seconds++) {
    // The dev indexer answers after a zero timer, so zero timers run before each second passes.
    for (let turn = 0; turn < 4; turn++) {
      await new Promise((done) => setImmediate(done));
      t.mock.timers.tick(0);
    }
    each(seconds);
    t.mock.timers.tick(1000);
  }
  stop.abort();
  t.mock.timers.reset();
  return { outcome, seconds };
}

test('a new account and then its grant reach the indexer during the same call', async (t) => {
  let elapsed = 0;
  const run = await ceremony();
  const input = {
    ...run.input,
    indexer: {
      callInputs: async (address: string) =>
        elapsed >= 4 ? indexer.callInputs(address) : undefined,
    },
    module: module(() => (elapsed >= 10 ? run.issued : undefined)),
  };
  const { outcome, seconds } = await underFakeTimers(
    t,
    (signal) => receiveGrant(input, run.fragment, { signal }),
    (s) => (elapsed = s),
  );
  assert.ok(outcome && 'value' in outcome && outcome.value.result === 'granted');
  assert.ok(seconds >= 10 && seconds <= 14, String(seconds));
});

test('a record that never reaches the indexer refuses after about a minute and keeps the request', async (t) => {
  const run = await ceremony({ record: () => undefined });
  const { outcome, seconds } = await underFakeTimers(t, (signal) =>
    receiveGrant(run.input, run.fragment, { signal }),
  );
  assert.ok(outcome && 'error' in outcome);
  assert.equal((outcome.error as { reason?: string }).reason, 'not-indexed');
  assert.ok(seconds >= 55 && seconds <= 65, String(seconds));
  const later = { ...run.input, module: module(() => run.issued) };
  assert.equal((await receiveGrant(later, run.fragment)).result, 'granted');
});

test('an abort during the wait ends the call and keeps the request', async () => {
  const run = await ceremony({ record: () => undefined });
  await assert.rejects(
    receiveGrant(run.input, run.fragment, { signal: AbortSignal.timeout(50) }),
    CancelledError,
  );
  const later = { ...run.input, module: module(() => run.issued) };
  assert.equal((await receiveGrant(later, run.fragment)).result, 'granted');
});
