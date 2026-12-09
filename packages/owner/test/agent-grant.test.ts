import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  be32,
  createSoftwareKeyProvider,
  jubjubWireKey,
  processLock,
  randomJubjubScalar,
  toHex,
} from '@midnight-ntwrk/mn-passport-core';
import {
  AgentRequestRefusedError,
  agentGrantIssue,
  issueAgentGrant,
  memoryNonces,
  type AgentGrantsInput,
} from '@midnight-ntwrk/mn-passport-owner';
import type { AgentGrantRequest } from '@midnight-ntwrk/mn-passport-protocol';
import { memoryStore } from './fake-chain.js';

const secretKey = be32(randomJubjubScalar((n) => new Uint8Array(randomBytes(n))));
const request = (clientId: string): AgentGrantRequest => ({
  v: { major: 2, minor: 0 },
  chain: 'midnight:undeployed',
  aud: 'https://passport.example',
  iat: 1,
  exp: 2,
  client_id: clientId,
  grantee: { scheme: 'schnorr_jubjub', pk: toHex(jubjubWireKey(secretKey)) },
  grants: [{ slot: 0, scope: { operations: [], read: true } }],
  nonce: '11'.repeat(32),
});

test('the issue of an agent request takes the key that the agent signs with', async () => {
  const issue = agentGrantIssue({ request: request('self:bot') });
  const key = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey });
  // A key in the wrong byte order gives a grant id that the agent's key never spends.
  assert.equal(
    issue.grantee.scheme === 'jubjub' && toHex(issue.grantee.publicKey),
    toHex(await key.publicKey()),
  );
  assert.equal(issue.origin, 'self:bot');
});

test('the owner may rename a self: request to a self: label, and no other', () => {
  const origin = (clientId: string, label: string) =>
    agentGrantIssue({ request: request(clientId), label }).origin;
  assert.equal(origin('self:bot', 'self:my-bot'), 'self:my-bot');
  assert.equal(origin('rdns:com.example.bot', 'rdns:com.example.bot'), 'rdns:com.example.bot');
  assert.equal(origin('mais:bot', 'mais:bot'), 'mais:bot');
  assert.throws(() => origin('rdns:com.example.bot', 'self:my-bot'), RangeError);
  assert.throws(() => origin('self:bot', 'rdns:com.example.bot'), RangeError);
  assert.throws(() => origin('mais:bot', 'self:bot'), RangeError);
  assert.throws(() => origin('self:bot', 'mais:bot'), RangeError);
  assert.throws(() => origin('self:bot', 'https://bank.example'), RangeError);
  assert.throws(() => origin('self:bot', 'self:My Bot'), RangeError);
});

const spendScope = {
  operations: ['withdraw_unshielded'],
  read: false,
  bounds: {
    color: '00'.repeat(32),
    perCallCap: 1n,
    cap: 1n,
    maxCoinValue: 1n,
    expiresAt: null,
    recipient: null,
    caller: null,
  },
} as const;
const asked = { ...request('self:bot'), grants: [{ slot: 0, scope: spendScope }] };
const fail = (what: string) => () => assert.fail(what);
const owner = (nonces = memoryNonces()): AgentGrantsInput => ({
  module: {
    ledger: fail('no state read'),
    pureCircuits: {
      derive_grant_id_with_p256: () => new Uint8Array(32),
      derive_grant_id_with_jubjub: () => new Uint8Array(32),
    },
  },
  address: 'ab'.repeat(32),
  local: memoryStore(),
  indexer: { callInputs: fail('no state read'), latestBlockTime: async () => 1 },
  build: fail('no prompt'),
  prover: { prove: fail('no proof') },
  sender: { send: fail('no send') },
  originLength: 0,
  randomBytes: (n) => new Uint8Array(n),
  timeoutMs: 1_000,
  sleep: async () => undefined,
  authorizer: asked.aud,
  chain: asked.chain,
  nonces,
});
const refusal = (reason: string) => (error: unknown) =>
  error instanceof AgentRequestRefusedError && error.reason === reason;

test('a request for another app or network, or one answered before, stops before any read', async () => {
  await assert.rejects(
    issueAgentGrant(owner(), { request: { ...asked, aud: 'https://evil.example' } }),
    refusal('audience'),
  );
  await assert.rejects(
    issueAgentGrant(owner(), { request: { ...asked, chain: 'midnight:preview' } }),
    refusal('chain'),
  );
  const nonces = memoryNonces();
  await nonces.mark(asked.nonce, asked.exp);
  await assert.rejects(issueAgentGrant(owner(nonces), { request: asked }), refusal('used'));
});

test('an issue that fails leaves the nonce free for a second try', async () => {
  const input = owner();
  await assert.rejects(issueAgentGrant(input, { request: asked }), /no state read/);
  await assert.rejects(issueAgentGrant(input, { request: asked }), /no state read/);
});

test('two approvals of one request run one at a time', async () => {
  const steps: string[] = [];
  const nonces = memoryNonces();
  const input: AgentGrantsInput = {
    ...owner(nonces),
    lock: processLock(),
    nonces: {
      used: async (nonce) => {
        steps.push('used');
        return nonces.used(nonce);
      },
      mark: nonces.mark,
    },
    indexer: {
      callInputs: async () => {
        steps.push('issue');
        throw new Error('stop');
      },
      latestBlockTime: async () => 1,
    },
  };
  await Promise.allSettled([
    issueAgentGrant(input, { request: asked }),
    issueAgentGrant(input, { request: asked }),
  ]);
  assert.deepEqual(steps, ['used', 'issue', 'used', 'issue']);
});

test('the memory store keeps a nonce until its exp', async () => {
  let now = 100;
  const nonces = memoryNonces(() => now);
  await nonces.mark('a', 100);
  await nonces.mark('b', 300);
  assert.equal(await nonces.used('a'), true);
  now = 101;
  await nonces.mark('c', 300);
  assert.deepEqual(
    [await nonces.used('a'), await nonces.used('b'), await nonces.used('c')],
    [false, true, true],
  );
});
