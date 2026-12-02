import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agentBinding,
  agentGrantLink,
  decodeGrantRequest,
  isAgentClientId,
  parseAgentGrantLink,
} from '@midnight-ntwrk/mn-passport-protocol';

const request = {
  v: { major: 2, minor: 0 },
  chain: 'midnight:preview',
  aud: 'https://passport.example',
  iat: 1790000000,
  exp: 1790000600,
  client_id: 'rdns:com.example.agent',
  grantee: { scheme: 'schnorr_jubjub', pk: 'ab'.repeat(64) },
  grants: [{ slot: 0, scope: ['midnight:account:read'] }],
  read_pk: '2a'.repeat(32),
  nonce: '11'.repeat(32),
};
const errorOf = (members: Record<string, unknown>) => {
  const param = Buffer.from(JSON.stringify({ ...request, ...members })).toString('base64url');
  const result = decodeGrantRequest(param, agentBinding);
  return result.ok ? 'ok' : result.error;
};

test('the agent binding takes a JubJub key with a non-browser label', () => {
  assert.equal(errorOf({}), 'ok');
  assert.equal(errorOf({ exp: request.iat + 601 }), 'invalid_request');
  assert.equal(errorOf({ exp: request.iat - 1 }), 'invalid_request');
  assert.equal(errorOf({ client_id: 'https://bank.example' }), 'invalid_request');
  assert.equal(errorOf({ redirect_uri: 'https://bank.example/cb' }), 'invalid_request');
  assert.equal(errorOf({ state: 'x'.repeat(32) }), 'invalid_request');
  const k1 = { scheme: 'ecdsa_secp256k1_sha256', envelope: 0, pk: 'ab'.repeat(64) };
  assert.equal(errorOf({ grantee: k1 }), 'unsupported_scheme');
});

test('isAgentClientId takes the three non-browser forms only', () => {
  const accepted = [
    'rdns:com.example.agent',
    `rdns:${'a'.repeat(253)}`,
    'mais:agent-7.x_y~z',
    `self:${'b'.repeat(64)}`,
    'self:my_script-2',
  ];
  const refused = [
    'https://bank.example',
    'rdns:Com.Example',
    'rdns:com..example',
    'rdns:com.example.',
    `rdns:${'a'.repeat(254)}`,
    'mais:Agent',
    'mais:a/b',
    `self:${'b'.repeat(65)}`,
    'self:',
    'self:my label',
    'SELF:x',
  ];
  for (const id of accepted) assert.ok(isAgentClientId(id), id);
  for (const id of refused) assert.ok(!isAgentClientId(id), id);
});

test('an agent link gives back the strings as written, in either order', () => {
  assert.deepEqual(parseAgentGrantLink(agentGrantLink('eyJ2IjoxfQ', 'eyJ0In0')), {
    request: 'eyJ2IjoxfQ',
    proof: 'eyJ0In0',
  });
  assert.deepEqual(parseAgentGrantLink('midnight-passport:grant?proof=b-_&request=a'), {
    request: 'a',
    proof: 'b-_',
  });
});

test('a link is refused unless it holds request and proof once each', () => {
  const refused = [
    'https://passport.example/grant#request=a&proof=b',
    'midnight-passport:grant?request=a',
    'midnight-passport:grant?request=a&request=b',
    'midnight-passport:grant?request=a&proof=b&state=c',
    'midnight-passport:grant?request=a&token=b',
    'midnight-passport:grant?request=a%3D&proof=b',
    'midnight-passport:grant?request=a=&proof=b',
    'midnight-passport:grant?request=&proof=b',
  ];
  for (const link of refused) assert.equal(parseAgentGrantLink(link), undefined, link);
  assert.throws(() => agentGrantLink('YQ==', 'b'), RangeError);
});
