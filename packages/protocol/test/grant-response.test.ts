import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeGrantResponse,
  encodeGrantResponse,
  type GrantResponse,
} from '@midnight-ntwrk/mn-passport-protocol';

const hex = (byte: string) => byte.repeat(32);
const scope = Buffer.from('{"read":false}').toString('base64url');
const granted: GrantResponse = {
  v: { major: 2, minor: 0 },
  state: 'Zq3xT9vLm2Kp8RwY4sNb7H',
  iss: 'https://passport.example',
  result: 'granted',
  chain: 'midnight:preview',
  account: hex('0a'),
  records: [
    { grant_id: hex('01'), scope_salt: hex('02'), scope },
    { grant_id: hex('03'), scope_salt: hex('04'), scope },
  ],
  tx: hex('05'),
};
const TEXT =
  `v=2.0&state=Zq3xT9vLm2Kp8RwY4sNb7H&iss=https%3A%2F%2Fpassport.example&result=granted` +
  `&chain=midnight%3Apreview&account=${hex('0a')}` +
  `&grant_id=${hex('01')}&scope_salt=${hex('02')}&scope=${scope}` +
  `&grant_id=${hex('03')}&scope_salt=${hex('04')}&scope=${scope}&tx=${hex('05')}`;

const errorOf = (text: string) => {
  const result = decodeGrantResponse(text);
  return result.ok ? 'ok' : result.error;
};

test('the vector: a granted response encodes to the exact text and reads back, records in order', () => {
  assert.equal(encodeGrantResponse(granted), TEXT);
  assert.deepEqual(decodeGrantResponse(`#${TEXT}`), { ok: true, response: granted });
});

test('an error response with a description round-trips', () => {
  const denied: GrantResponse = {
    v: { major: 2, minor: 0 },
    result: 'error',
    error: 'invalid_scope',
    error_description: 'Bounds & caps: 50% off',
  };
  assert.deepEqual(decodeGrantResponse(encodeGrantResponse(denied)), {
    ok: true,
    response: denied,
  });
});

test('another major is unsupported_version, even with parameters of its own', () => {
  assert.equal(errorOf(TEXT.replace('v=2.0', 'v=3.0') + '&seal_v3=x'), 'unsupported_version');
  assert.equal(errorOf(TEXT.replace('v=2.0', 'v=1.4')), 'unsupported_version');
});

test('a newer minor is unsupported even with known fields', () => {
  assert.equal(errorOf(TEXT.replace('v=2.0', 'v=2.1')), 'unsupported_version');
  assert.equal(errorOf(TEXT.replace('v=2.0', 'v=2.1') + '&seal=x'), 'unsupported_version');
  assert.equal(errorOf(`${TEXT}&seal=x`), 'invalid_response');
});

test('a missing, repeated, or malformed version is invalid_response', () => {
  assert.equal(errorOf(TEXT.replace('v=2.0&', '')), 'invalid_response');
  assert.equal(errorOf(`v=2.0&${TEXT}`), 'invalid_response');
  assert.equal(errorOf(TEXT.replace('v=2.0', 'v=2')), 'invalid_response');
});

test('records that do not line up, or a repeated single parameter, are refused', () => {
  assert.equal(errorOf(TEXT.replace(`&scope=${scope}&tx`, '&tx')), 'invalid_response');
  assert.equal(errorOf(`${TEXT}&account=${hex('0b')}`), 'invalid_response');
  assert.equal(
    errorOf(
      TEXT.replace(/&grant_id=[^&]*/g, '')
        .replace(/&scope_salt=[^&]*/g, '')
        .replace(/&scope=[^&]*/g, ''),
    ),
    'invalid_response',
  );
});

test('a result kind of a newer minor is unsupported_version, and of this minor invalid', () => {
  assert.equal(
    errorOf(TEXT.replace('v=2.0', 'v=2.1').replace('granted', 'partial')),
    'unsupported_version',
  );
  assert.equal(errorOf(TEXT.replace('granted', 'partial')), 'invalid_response');
});

test('a view on a pending response, or grant parameters on an error, are refused', () => {
  assert.equal(
    errorOf(`v=2.0&result=denied&error=access_denied&account=${hex('0a')}`),
    'invalid_response',
  );
  assert.equal(errorOf(TEXT.replace('granted', 'pending') + '&view=AAAA'), 'invalid_response');
  assert.equal(
    errorOf(`v=2.0&result=denied&error=access_denied&grant_id=${hex('01')}`),
    'invalid_response',
  );
});

test('a scope that is not a base64url JSON object is invalid_response', () => {
  for (const text of ['not JSON', '[]']) {
    const bad = Buffer.from(text).toString('base64url');
    assert.equal(errorOf(TEXT.replace(`scope=${scope}`, `scope=${bad}`)), 'invalid_response');
  }
});

test('a bad escape or a chain that is not canonical is refused, not thrown', () => {
  assert.equal(errorOf(TEXT.replace('v=2.0', 'v=2.0%')), 'invalid_response');
  assert.equal(
    errorOf(TEXT.replace('midnight%3Apreview', 'Midnight%3Apreview')),
    'invalid_response',
  );
});

test('iss must be a normalized web origin, and a localhost authorizer reads', () => {
  const at = (iss: string) => errorOf(TEXT.replace('https%3A%2F%2Fpassport.example', iss));
  assert.equal(at(encodeURIComponent('http://localhost:5282')), 'ok');
  assert.equal(at(encodeURIComponent('http://passport.example')), 'invalid_response');
  assert.equal(at(encodeURIComponent('https://passport.example/')), 'invalid_response');
});
