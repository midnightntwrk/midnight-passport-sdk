import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { ContractOperation, ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import { processLock, toHex, webauthnPolicy } from '@midnight-ntwrk/mn-passport-core';
import { readGrant } from '@midnight-ntwrk/mn-passport-core/chain';
import {
  grantsToReplace,
  issueGrant,
  type GrantIssue,
  type GrantsInput,
} from '@midnight-ntwrk/mn-passport-owner';
import type { GrantBounds, GrantScope } from '@midnight-ntwrk/mn-passport-protocol';
import { memoryStore } from './fake-chain.js';
import { bornAccount, dir } from './compiled-account.js';
import { site } from './fake-webauthn.js';

const block = { height: 1, hash: '00'.repeat(32) };
const keys = Array.from({ length: 2 }, () => {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
    format: 'jwk',
  });
  const coordinate = (c = '') => Buffer.from(c, 'base64url');
  return new Uint8Array([...coordinate(jwk.x), ...coordinate(jwk.y)]);
});
const bounds: GrantBounds = {
  color: '04'.repeat(32),
  perCallCap: 100n,
  cap: 1000n,
  maxCoinValue: 100n,
  expiresAt: null,
  recipient: null,
  caller: null,
};
const scope: GrantScope = { operations: ['withdraw_unshielded'], read: false, bounds };
const p256 = (n: 0 | 1) =>
  ({
    scheme: 'p256',
    publicKey: keys[n] ?? assert.fail(),
    rpIdHash: webauthnPolicy(site.rpId, site.origin).rpIdHash,
  }) as const;

function grantInput(
  born: Awaited<ReturnType<typeof bornAccount>>,
  beforeBuild?: (builds: number) => Promise<unknown>,
) {
  const { compiled, address, noCoin } = born;
  const state = new ContractState();
  const calls: string[] = [];
  const input: GrantsInput = {
    module: compiled,
    address,
    local: memoryStore(),
    indexer: {
      latestBlockTime: async () => Date.now(),
      callInputs: async () => {
        state.data = born.state();
        return {
          state: { address, bytes: state.serialize(), block },
          ledgerParameters: new Uint8Array(),
          zswapChainState: new Uint8Array(),
          block,
        };
      },
    },
    build: async (call) => {
      calls.push(call.circuit);
      await beforeBuild?.(calls.length);
      await born.signed(call, noCoin);
      return {
        transaction: { stage: 'unproven', bytes: new Uint8Array() },
        circuit: `${call.circuit}_with_p256`,
        change: undefined,
        authNonce: 0n,
      };
    },
    prover: { prove: async (tx) => ({ stage: 'proven', bytes: tx.bytes }) },
    sender: {
      send: async (build) => {
        await build({});
        return { id: 'tx', level: 'final', block, result: 'succeeded' };
      },
    },
    originLength: site.originLength,
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
    timeoutMs: 1_000,
    sleep: async () => undefined,
  };
  return { input, calls, state };
}

test('an invalid or already expired grant stops before the prompt', async () => {
  const store = new Map<string, Uint8Array>();
  const input: GrantsInput = {
    module: {
      ledger: () => assert.fail('no state read'),
      pureCircuits: {
        derive_grant_id_with_p256: () => new Uint8Array(32),
        derive_grant_id_with_jubjub: () => new Uint8Array(32),
      },
    },
    address: 'ab'.repeat(32),
    local: memoryStore(store),
    indexer: {
      callInputs: () => assert.fail('no state read'),
      latestBlockTime: async () => 2_000_500,
    },
    build: () => assert.fail('no prompt'),
    prover: { prove: () => assert.fail('no proof') },
    sender: { send: () => assert.fail('no send') },
    originLength: site.originLength,
    randomBytes: (n) => new Uint8Array(n),
    timeoutMs: 1_000,
    sleep: async () => undefined,
  };
  const issue = (request: Partial<GrantIssue>) =>
    issueGrant(input, { origin: site.origin, grantee: p256(1), scope, ...request });
  await assert.rejects(
    issue({ scope: { ...scope, bounds: { ...bounds, perCallCap: 1001n } } }),
    /per_call_above_cap/,
  );
  const expiring = (expiresAt: number) =>
    issue({ scope: { ...scope, bounds: { ...bounds, expiresAt } } });
  await assert.rejects(expiring(2_000), /expired/);
  await assert.rejects(expiring(2_001), /no state read/);
  // Rotate-before-share is not built, so a grantee must not get the viewing key.
  await assert.rejects(issue({ scope: { operations: [], read: true } }), RangeError);
  // The p256 grant spend rebuilds the client data from an origin of the profile's length.
  await assert.rejects(issue({ origin: 'https://bank.example' }), RangeError);
  // Without the index, the earlier grant of the origin would stay live.
  store.set(`passport:grant-origins:v1:${'ab'.repeat(32)}`, Uint8Array.of(0x7b));
  await assert.rejects(issue({}), RangeError);
});

test(
  'a JubJub grant on an account without the grant-spend set stops before the prompt',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const born = await bornAccount('acc-module-grant-unset.js');
    const input: GrantsInput = {
      ...grantInput(born).input,
      build: () => assert.fail('no prompt'),
      prover: { prove: () => assert.fail('no proof') },
      sender: { send: (build) => build({}).then(() => assert.fail('no send')) },
    };
    const point = born.compiled.pureCircuits.compute_public_point_with_jubjub(7n);
    const be = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
    await assert.rejects(
      issueGrant(input, {
        origin: 'self:agent',
        grantee: { scheme: 'jubjub', publicKey: new Uint8Array([...be(point.x), ...be(point.y)]) },
        scope,
      }),
      { code: 'CIRCUIT_NOT_DEPLOYED' },
    );
  },
);

test(
  'with the compiled module, an issue lands and reads back, and a second grant for the origin revokes the first',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const born = await bornAccount('acc-module-grant.js');
    const { compiled, authenticator, noCoin } = born;
    const spend = new ContractOperation();
    spend.verifierKey = await born.artifact.read(
      'keys/withdraw_unshielded_with_grant_jubjub.verifier',
    );
    const { input, calls, state } = grantInput(born);
    state.setOperation('withdraw_unshielded_with_grant_jubjub', spend);
    const live = async (id: Uint8Array) => (await readGrant(input, id))?.status === 'live';
    const jubjub = compiled.pureCircuits.compute_public_point_with_jubjub(7n);
    const be = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
    const prompts = authenticator.prompts;

    const first = await issueGrant(input, { origin: site.origin, grantee: p256(0), scope });
    // The openings that the grantee gets must open the record's commitment, or it cannot spend.
    const opened = compiled.pureCircuits.derive_grant_object_commit(
      first.salt,
      Buffer.from(bounds.color, 'hex'),
      0n,
      new Uint8Array(32),
      first.maxCoinValue,
    );
    assert.equal(toHex(first.record.scope.object_commit), toHex(opened));
    assert.deepEqual(
      [first.record.active, first.record.scope.per_call_cap, first.record.scope.cap],
      [true, 100n, 1000n],
    );
    const other = await issueGrant(input, {
      origin: 'self:agent',
      grantee: { scheme: 'jubjub', publicKey: new Uint8Array([...be(jubjub.x), ...be(jubjub.y)]) },
      scope,
    });
    assert.deepEqual([first.revoked, other.revoked], [[], []]);

    // A consent screen names what the issue revokes, so the read and the issue must agree.
    const toReplace = async (n: 0 | 1) =>
      (await grantsToReplace(input, { origin: site.origin, grantee: p256(n) })).map(toHex);
    assert.deepEqual(await toReplace(1), [toHex(first.grantId)]);
    const second = await issueGrant(input, { origin: site.origin, grantee: p256(1), scope });
    assert.deepEqual(second.revoked.map(toHex), [toHex(first.grantId)]);
    assert.deepEqual(
      [await live(first.grantId), await live(second.grantId), await live(other.grantId)],
      [false, true, true],
    );
    // The same key again: same id, so the live record is revoked before the issue.
    assert.deepEqual(await toReplace(1), [toHex(second.grantId)]);
    const again = await issueGrant(input, { origin: site.origin, grantee: p256(1), scope });
    assert.equal(toHex(again.grantId), toHex(second.grantId));
    assert.deepEqual(again.revoked.map(toHex), [toHex(second.grantId)]);
    assert.notEqual(toHex(again.salt), toHex(second.salt));
    assert.equal(await live(again.grantId), true);
    assert.deepEqual(calls, [
      'issue_grant',
      'issue_grant',
      'revoke_grant',
      'issue_grant',
      'revoke_grant',
      'issue_grant',
    ]);
    assert.equal(authenticator.prompts - prompts, calls.length);

    // Another device has no index, so it cannot tell which live grant is this origin's.
    const elsewhere = { ...input, local: memoryStore() };
    await assert.rejects(
      issueGrant(elsewhere, { origin: site.origin, grantee: p256(1), scope }),
      RangeError,
    );
    assert.equal(calls.length, 6);
    // A new agent key for the same service must retire the old identity before it can act.
    const rotated = compiled.pureCircuits.compute_public_point_with_jubjub(8n);
    const agent = await issueGrant(input, {
      origin: 'self:agent',
      grantee: {
        scheme: 'jubjub',
        publicKey: new Uint8Array([...be(rotated.x), ...be(rotated.y)]),
      },
      scope,
    });
    assert.deepEqual(agent.revoked.map(toHex), [toHex(other.grantId)]);
    assert.equal(await live(other.grantId), false);
    assert.equal(await live(agent.grantId), true);
    await born.signed({ circuit: 'revoke_grant', grantId: agent.grantId }, noCoin);
    assert.equal(await live(agent.grantId), false);
    // Only the id that it issues is live, so the same key may come back on a new device.
    const back = await issueGrant(elsewhere, { origin: site.origin, grantee: p256(1), scope });
    assert.deepEqual(back.revoked.map(toHex), [toHex(second.grantId)]);
  },
);

test(
  'an unindexed grant stops approval only until the chain confirms expiry',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const { input, calls } = grantInput(await bornAccount('acc-module-grant-expiry.js'));
    let time: number | undefined = 99_999;
    const indexer = { ...input.indexer, latestBlockTime: async () => time };
    const prior = await issueGrant(
      { ...input, indexer },
      {
        origin: site.origin,
        grantee: p256(0),
        scope: { ...scope, bounds: { ...bounds, expiresAt: 100 } },
      },
    );
    const away = { ...input, indexer, local: memoryStore() };
    const next = { origin: site.origin, grantee: p256(1), scope };
    for (time of [undefined, 99_999]) {
      await assert.rejects(grantsToReplace(away, next), /local index/);
      await assert.rejects(issueGrant(away, next), /local index/);
    }
    time = 100_000;
    // An expired record still occupies its own ID until explicitly revoked.
    assert.deepEqual(await grantsToReplace(away, { ...next, grantee: p256(0) }), [prior.grantId]);
    assert.deepEqual(await grantsToReplace({ ...input, indexer }, next), []);
    assert.deepEqual(await grantsToReplace(away, next), []);
    assert.deepEqual((await issueGrant(away, next)).revoked, []);
    assert.deepEqual(calls, ['issue_grant', 'issue_grant']);
  },
);

test(
  'two tabs that issue for one origin under the platform lock leave one live grant',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    // The second tab's first prompt comes after the first tab's issue is final.
    const born = await bornAccount('acc-module-grant-lock.js');
    const { input: base } = grantInput(born, async (builds) =>
      builds === 2 ? firstRun : undefined,
    );
    const input = { ...base, lock: processLock() };
    const firstRun = issueGrant(input, { origin: site.origin, grantee: p256(0), scope });
    const second = await issueGrant(input, { origin: site.origin, grantee: p256(1), scope });
    assert.deepEqual(second.revoked.map(toHex), [toHex((await firstRun).grantId)]);
  },
);

test(
  'two tabs that issue for two origins under the platform lock keep both in the index',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const { input: base } = grantInput(await bornAccount('acc-module-grant-origins.js'));
    const entries = new Map<string, Uint8Array>();
    const local = memoryStore(entries);
    const input: GrantsInput = {
      ...base,
      lock: processLock(),
      local: {
        ...local,
        // Without the lock, the second tab reads the index before the first one writes it.
        set: async (key, value) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          await local.set(key, value);
        },
      },
    };
    const other = 'https://passport.tesu';
    await Promise.all([
      issueGrant(input, { origin: site.origin, grantee: p256(0), scope }),
      issueGrant(input, { origin: other, grantee: p256(1), scope }),
    ]);
    const bytes = entries.get(`passport:grant-origins:v1:${input.address}`) ?? assert.fail();
    const index: unknown = JSON.parse(Buffer.from(bytes).toString());
    assert.ok(typeof index === 'object' && index !== null);
    assert.deepEqual(Object.keys(index).sort(), [site.origin, other].sort());
  },
);
