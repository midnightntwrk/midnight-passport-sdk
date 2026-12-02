import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DOMAIN_TAGS,
  decodeGrantProof,
  decodeGrantRequest,
  encodeGrantRequest,
  grantRequestDigest,
} from '@midnight-ntwrk/mn-passport-protocol';
import type { BindingReader, GrantRequest } from '@midnight-ntwrk/mn-passport-protocol';

const hex = (byte: string) => byte.repeat(32);
const noBinding: BindingReader<object> = { members: [], read: () => ({}) };
const labelBinding: BindingReader<{ label: string }> = {
  members: ['label'],
  read: (object) =>
    typeof object.label === 'string' ? { label: object.label } : 'invalid_request',
};

const request: GrantRequest<object> = {
  v: { major: 2, minor: 0 },
  chain: 'midnight:preview',
  aud: 'https://passport.example',
  iat: 1790000000,
  exp: 1790000600,
  client_id: 'https://bank.example',
  grantee: { scheme: 'ecdsa_secp256r1_webauthn', pk: hex('ab') + hex('cd') },
  grants: [
    {
      slot: 0,
      scope: ['midnight:account:withdraw_unshielded'],
      bounds: {
        color: hex('00'),
        per_call_cap: '100',
        cap: '1000',
        max_coin_value: '100',
        expires_at: 0,
        recipient: null,
      },
    },
  ],
  nonce: hex('11'),
};

// Built with Buffer, not with the package, so a fault in the encoder cannot hide here.
const param = (value: unknown, space?: number) =>
  Buffer.from(JSON.stringify(value, null, space)).toString('base64url');
const errorOf = (value: unknown) => {
  const result = decodeGrantRequest(param(value), noBinding);
  return result.ok ? 'ok' : result.error;
};

test('the digest is SHA-256 of the tag padded to 64 bytes and the parameter text', () => {
  const text = encodeGrantRequest(request);
  const tag = Buffer.alloc(64);
  tag.write(DOMAIN_TAGS.grantRequest, 'ascii');
  const expected = createHash('sha256').update(tag).update(text, 'ascii').digest();
  assert.deepEqual(Buffer.from(grantRequestDigest(text)), expected);
});

test('decode returns the object and the digest of the text as received, not of a new copy', () => {
  const spaced = param(request, 2);
  const result = decodeGrantRequest(spaced, noBinding);
  assert.ok(result.ok);
  assert.deepEqual(result.request, request);
  assert.deepEqual(result.digest, grantRequestDigest(spaced));
  assert.notDeepEqual(result.digest, grantRequestDigest(encodeGrantRequest(request)));
});

test('a newer major with a new member is unsupported_version, not invalid_request', () => {
  assert.equal(errorOf({ ...request, v: { major: 3, minor: 0 }, extra: 1 }), 'unsupported_version');
  assert.equal(errorOf({ ...request, v: { major: 2, minor: 7 } }), 'ok');
});

test('a malformed version is invalid_request', () => {
  assert.equal(errorOf({ ...request, v: 2 }), 'invalid_request');
  assert.equal(errorOf({ ...request, v: { major: 2 } }), 'invalid_request');
});

test('the member set is strict, and a binding adds only its own members', () => {
  assert.equal(errorOf({ ...request, label: 'x' }), 'invalid_request');
  // JSON drops an undefined member.
  assert.equal(errorOf({ ...request, nonce: undefined }), 'invalid_request');
  const labeled = decodeGrantRequest(param({ ...request, label: 'bot' }), labelBinding);
  assert.ok(labeled.ok);
  assert.equal(labeled.request.label, 'bot');
  assert.deepEqual(decodeGrantRequest(param(request), labelBinding), {
    ok: false,
    error: 'invalid_request',
  });
});

test('a text that is not canonical base64url of ASCII JSON is invalid_request', () => {
  // A length that is not a multiple of 3 leaves spare bits in the last character.
  const base = JSON.stringify(request);
  const json = base.length % 3 === 0 ? `${base} ` : base;
  assert.notEqual(json.length % 3, 0);
  const text = Buffer.from(json).toString('base64url');
  assert.ok(decodeGrantRequest(text, noBinding).ok);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(text.slice(-1));
  for (const bad of [
    `${text}=`,
    text.slice(0, -1) + alphabet.charAt(last ^ 1),
    Buffer.from(JSON.stringify({ ...request, chain: 'midnight:prévieẃ' })).toString('base64url'),
    Buffer.from('[1]').toString('base64url'),
  ]) {
    assert.deepEqual(decodeGrantRequest(bad, noBinding), { ok: false, error: 'invalid_request' });
  }
});

test('an unknown scheme is unsupported_scheme; a k256 key needs its envelope', () => {
  assert.equal(
    errorOf({ ...request, grantee: { scheme: 'schnorr_bip340', pk: hex('ab') + hex('cd') } }),
    'unsupported_scheme',
  );
  const k1 = { scheme: 'ecdsa_secp256k1_sha256', pk: hex('ab') + hex('cd') };
  assert.equal(errorOf({ ...request, grantee: k1 }), 'invalid_request');
  assert.equal(errorOf({ ...request, grantee: { ...k1, envelope: 1 } }), 'ok');
  assert.equal(errorOf({ ...request, grantee: { ...k1, envelope: 2 } }), 'invalid_request');
});

test('scope refusals are invalid_scope', () => {
  const [grant] = request.grants;
  const read = { slot: 1, scope: ['midnight:account:read'] };
  assert.equal(errorOf({ ...request, grants: [grant, read] }), 'ok');
  assert.equal(
    errorOf({ ...request, grants: [{ ...read, scope: ['midnight:account:signin'] }] }),
    'invalid_scope',
  );
  assert.equal(errorOf({ ...request, grants: [grant, { ...read, slot: 0 }] }), 'invalid_scope');
  assert.equal(
    errorOf({ ...request, grants: [{ ...read, bounds: grant?.bounds }] }),
    'invalid_scope',
  );
  assert.equal(errorOf({ ...request, grants: [{ ...grant, bounds: undefined }] }), 'invalid_scope');
});

test('an amount must be a canonical Uint<128> decimal', () => {
  const [grant] = request.grants;
  const withCap = (cap: string) =>
    errorOf({ ...request, grants: [{ ...grant, bounds: { ...grant?.bounds, cap } }] });
  assert.equal(withCap((2n ** 128n - 1n).toString()), 'ok');
  assert.equal(withCap((2n ** 128n).toString()), 'invalid_request');
  assert.equal(withCap('0100'), 'invalid_request');
});

test('the proof member set depends on its type', () => {
  const proofOf = (value: unknown) => decodeGrantProof(param(value)).ok;
  const webauthn = {
    type: 'webauthn',
    client_data_json: 'e30',
    authenticator_data: 'AA',
    signature: 'MA',
  };
  assert.ok(proofOf(webauthn));
  assert.ok(!proofOf({ ...webauthn, signature: '' }));
  assert.ok(!proofOf({ type: 'signature', key_signature: hex('ab') + hex('cd'), signature: 'MA' }));
  assert.ok(proofOf({ type: 'signature', key_signature: hex('ab') + hex('cd') }));
  assert.ok(!proofOf({ type: 'signature', key_signature: hex('ab') }));
});
