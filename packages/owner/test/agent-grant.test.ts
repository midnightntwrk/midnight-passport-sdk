import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  be32,
  createSoftwareKeyProvider,
  jubjubWireKey,
  randomJubjubScalar,
  toHex,
} from '@midnight-ntwrk/mn-passport-core';
import { agentGrantIssue } from '@midnight-ntwrk/mn-passport-owner';
import type { AgentGrantRequest } from '@midnight-ntwrk/mn-passport-protocol';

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
