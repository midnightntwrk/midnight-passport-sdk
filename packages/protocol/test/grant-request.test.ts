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

// The wire form, written out, so a fault in the scope codec cannot hide here.
const wire = {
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
const request: GrantRequest<object> = {
  ...wire,
  grantee: { scheme: 'ecdsa_secp256r1_webauthn', pk: hex('ab') + hex('cd') },
  grants: [
    {
      slot: 0,
      scope: {
        operations: ['withdraw_unshielded'],
        read: false,
        bounds: {
          color: hex('00'),
          perCallCap: 100n,
          cap: 1000n,
          maxCoinValue: 100n,
          expiresAt: null,
          recipient: null,
          caller: null,
        },
      },
    },
  ],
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
  const spaced = param(wire, 2);
  const result = decodeGrantRequest(spaced, noBinding);
  assert.ok(result.ok);
  assert.deepEqual(result.request, request);
  assert.deepEqual(result.digest, grantRequestDigest(spaced));
  assert.notDeepEqual(result.digest, grantRequestDigest(encodeGrantRequest(request)));
});

test('another major is unsupported_version, even with members of its own', () => {
  assert.equal(errorOf({ ...wire, v: { major: 3, minor: 0 }, extra: 1 }), 'unsupported_version');
  assert.equal(errorOf({ ...wire, v: { major: 1, minor: 0 } }), 'unsupported_version');
  // The MIP integer form.
  assert.equal(errorOf({ ...wire, v: 1 }), 'unsupported_version');
});

test('a newer minor is unsupported even with known fields', () => {
  assert.equal(errorOf({ ...wire, v: { major: 2, minor: 7 } }), 'unsupported_version');
  assert.equal(errorOf({ ...wire, v: { major: 2, minor: 7 }, extra: 1 }), 'unsupported_version');
  assert.equal(errorOf({ ...wire, extra: 1 }), 'invalid_request');
  const grantee = { ...wire.grantee, extra: 1 };
  assert.equal(errorOf({ ...wire, v: { major: 2, minor: 7 }, grantee }), 'unsupported_version');
  assert.equal(errorOf({ ...wire, grantee }), 'invalid_request');
});

test('a malformed version is invalid_request', () => {
  assert.equal(errorOf({ ...wire, v: '2.0' }), 'invalid_request');
  assert.equal(errorOf({ ...wire, v: { major: 2 } }), 'invalid_request');
});

test('the member set is strict, and a binding adds only its own members', () => {
  assert.equal(errorOf({ ...wire, label: 'x' }), 'invalid_request');
  // JSON drops an undefined member.
  assert.equal(errorOf({ ...wire, nonce: undefined }), 'invalid_request');
  const labeled = decodeGrantRequest(param({ ...wire, label: 'bot' }), labelBinding);
  assert.ok(labeled.ok);
  assert.equal(labeled.request.label, 'bot');
  assert.deepEqual(decodeGrantRequest(param(wire), labelBinding), {
    ok: false,
    error: 'invalid_request',
  });
});

test('a text that is not canonical base64url of ASCII JSON is invalid_request', () => {
  // A length that is not a multiple of 3 leaves spare bits in the last character.
  const base = JSON.stringify(wire);
  const json = base.length % 3 === 0 ? `${base} ` : base;
  assert.notEqual(json.length % 3, 0);
  const text = Buffer.from(json).toString('base64url');
  assert.ok(decodeGrantRequest(text, noBinding).ok);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(text.slice(-1));
  for (const bad of [
    `${text}=`,
    text.slice(0, -1) + alphabet.charAt(last ^ 1),
    Buffer.from(JSON.stringify({ ...wire, chain: 'midnight:prévieẃ' })).toString('base64url'),
    Buffer.from('[1]').toString('base64url'),
  ]) {
    assert.deepEqual(decodeGrantRequest(bad, noBinding), { ok: false, error: 'invalid_request' });
  }
});

test('an unknown scheme is unsupported_scheme; a k256 key needs its envelope', () => {
  assert.equal(
    errorOf({ ...wire, grantee: { scheme: 'schnorr_bip340', pk: hex('ab') + hex('cd') } }),
    'unsupported_scheme',
  );
  const k1 = { scheme: 'ecdsa_secp256k1_sha256', pk: hex('ab') + hex('cd') };
  assert.equal(errorOf({ ...wire, grantee: k1 }), 'invalid_request');
  assert.equal(errorOf({ ...wire, grantee: { ...k1, envelope: 1 } }), 'ok');
  assert.equal(errorOf({ ...wire, grantee: { ...k1, envelope: 2 } }), 'invalid_request');
});

test('a grants error is the request error, and read needs read_pk', () => {
  const [grant] = wire.grants;
  assert.equal(errorOf({ ...wire, grants: [{ ...grant, bounds: undefined }] }), 'invalid_scope');
  const read = { slot: 1, scope: ['midnight:account:read'] };
  assert.equal(errorOf({ ...wire, grants: [grant, read] }), 'invalid_request');
  assert.equal(errorOf({ ...wire, grants: [grant, read], read_pk: hex('2a') }), 'ok');
  // A shielded withdraw implies read.
  const shielded = { ...grant, scope: ['midnight:account:withdraw_shielded'] };
  assert.equal(errorOf({ ...wire, grants: [shielded] }), 'invalid_request');
});

test('a read_pk of low order or not below p is invalid_request', () => {
  const withKey = (read_pk: string) =>
    errorOf({ ...wire, grants: [{ slot: 0, scope: ['midnight:account:read'] }], read_pk });
  assert.equal(withKey(hex('00')), 'invalid_request');
  assert.equal(
    withKey('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'),
    'invalid_request',
  );
  // p itself, which reads as 0.
  assert.equal(withKey(`ed${'ff'.repeat(30)}7f`), 'invalid_request');
  assert.equal(withKey(`09${'00'.repeat(31)}`), 'ok');
});

test('encode writes the scope in its wire form', () => {
  const text = encodeGrantRequest(request);
  assert.deepEqual(JSON.parse(Buffer.from(text, 'base64url').toString('ascii')), wire);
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
