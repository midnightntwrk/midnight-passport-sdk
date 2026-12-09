import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  decodeGrantProof,
  decodeGrantRequest,
  encodeGrantProof,
  encodeGrantRequest,
  grantRequestDigest,
  grantRequestUrl,
  grantResponseUrl,
  readGrantFragment,
  readGrantResponse,
  requestedGrantsJson,
  verifyBrowserOriginProof,
  webauthnGrantProof,
} from '@midnight-ntwrk/mn-passport-protocol';
import type { BindingReader, GrantRequest } from '@midnight-ntwrk/mn-passport-protocol';

interface Vectors {
  readonly dapp: {
    /** The wire form. */
    readonly request: Readonly<Record<string, unknown>>;
    readonly request_param: string;
    readonly digest: string;
    readonly client_data_json: string;
    readonly authenticator_data: string;
    readonly signature: string;
    readonly rp_id_hash: string;
  };
  readonly authorizer: readonly {
    readonly name: string;
    readonly request: string;
    readonly proof: string;
    readonly result: string;
  }[];
}

// Made by scripts/grant-request-vectors.mjs with node:crypto only.
const vectors = JSON.parse(
  readFileSync(new URL('../test/fixtures/grant-request-vectors.json', import.meta.url), 'utf8'),
) as Vectors;
const { dapp } = vectors;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const param = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const errorOf = (request: string, proof: string) => {
  const result = verifyBrowserOriginProof(request, proof);
  return result.ok ? 'ok' : result.error;
};
const validProof = vectors.authorizer[0]?.proof ?? '';
const wireOf = (request: GrantRequest<object>) => ({
  ...request,
  grants: requestedGrantsJson(request.grants),
});

for (const vector of vectors.authorizer) {
  test(`authorizer vector: ${vector.name} is ${vector.result}`, () => {
    assert.equal(errorOf(vector.request, vector.proof), vector.result);
  });
}

test('dApp vector: the digest, and a proof built from the raw assertion bytes', () => {
  assert.equal(hex(grantRequestDigest(dapp.request_param)), dapp.digest);
  const proof = webauthnGrantProof({
    clientDataJSON: Buffer.from(dapp.client_data_json, 'hex'),
    authenticatorData: Buffer.from(dapp.authenticator_data, 'hex'),
    signature: Buffer.from(dapp.signature, 'hex'),
  });
  const result = verifyBrowserOriginProof(dapp.request_param, encodeGrantProof(proof));
  assert.ok(result.ok);
  assert.deepEqual(wireOf(result.request), dapp.request);
  assert.equal(hex(result.rpIdHash), dapp.rp_id_hash);
  assert.equal(hex(result.digest), dapp.digest);
});

test('a request round-trips through encode and decode', () => {
  const binding: BindingReader<Record<string, unknown>> = {
    members: ['redirect_uri', 'state'],
    read: ({ redirect_uri, state }) => ({ redirect_uri, state }),
  };
  const first = decodeGrantRequest(dapp.request_param, binding);
  assert.ok(first.ok);
  const result = decodeGrantRequest(encodeGrantRequest(first.request), binding);
  assert.ok(result.ok);
  assert.deepEqual(result.request, first.request);
  assert.deepEqual(wireOf(result.request), dapp.request);
});

test('client_id must be a normalized web origin, and redirect_uri must be on it', () => {
  const withOrigin = (origin: string, redirect = `${origin}/cb`) =>
    errorOf(param({ ...dapp.request, client_id: origin, redirect_uri: redirect }), validProof);
  for (const origin of [
    'https://Bank.example',
    'https://bank.example/',
    'https://bank.example:443',
    'http://bank.example',
    'https://bank.example:65536',
    'rdns:example.bank',
  ]) {
    assert.equal(withOrigin(origin), 'invalid_request', origin);
  }
  // These pass the form check and fail later, on the proof.
  assert.equal(withOrigin('http://localhost:5173'), 'invalid_proof');
  assert.equal(withOrigin('https://bank.example:8443'), 'invalid_proof');
  assert.equal(
    withOrigin('https://bank.example', 'https://bank.example@evil.example/cb'),
    'invalid_request',
  );
  assert.equal(withOrigin('https://bank.example', 'https://bank.example/cb#x'), 'invalid_request');
});

test('a short state is invalid_request', () => {
  assert.equal(errorOf(param({ ...dapp.request, state: 'AAAA' }), validProof), 'invalid_request');
});

test('a p256 grantee proof with a key signature, or one without its assertion, is refused', () => {
  const decoded = decodeGrantProof(validProof);
  assert.ok(decoded.ok && decoded.proof.type === 'webauthn');
  const extra = param({ ...decoded.proof, key_signature: 'ab'.repeat(96) });
  assert.equal(errorOf(dapp.request_param, extra), 'invalid_request');
  const bare = encodeGrantProof({ type: 'signature', key_signature: 'ab'.repeat(64) });
  assert.equal(errorOf(dapp.request_param, bare), 'invalid_proof');
});

test('the fragment carries request and proof once each, in either order', () => {
  const url = grantRequestUrl('https://passport.example', 'UkVR', 'UFJG');
  assert.equal(url, 'https://passport.example/grant#request=UkVR&proof=UFJG');
  assert.deepEqual(readGrantFragment(new URL(url).hash), { request: 'UkVR', proof: 'UFJG' });
  assert.deepEqual(readGrantFragment('proof=UFJG&x=1&request=UkVR'), {
    request: 'UkVR',
    proof: 'UFJG',
  });
  assert.equal(readGrantFragment('request=UkVR&proof=UFJG&request=UkVR'), undefined);
  assert.equal(readGrantFragment('request=UkVR'), undefined);
});

test('a possession proof without user presence and verification is invalid_proof', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const coordinate = (value = '') => Buffer.from(value, 'base64url').reverse();
  const body = {
    ...dapp.request,
    grantee: {
      scheme: 'ecdsa_secp256r1_webauthn',
      pk: Buffer.concat([coordinate(jwk.x), coordinate(jwk.y)]).toString('hex'),
    },
  };
  const request = Buffer.from(JSON.stringify(body)).toString('base64url');
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: Buffer.from(grantRequestDigest(request)).toString('base64url'),
      origin: 'https://bank.example',
      crossOrigin: false,
    }),
  );
  const proofWith = (flags: number) => {
    const authenticatorData = Buffer.concat([
      createHash('sha256').update('bank.example').digest(),
      Buffer.of(flags, 0, 0, 0, 0),
    ]);
    const signed = Buffer.concat([
      authenticatorData,
      createHash('sha256').update(clientDataJSON).digest(),
    ]);
    const signature = sign('sha256', signed, privateKey);
    return encodeGrantProof(webauthnGrantProof({ clientDataJSON, authenticatorData, signature }));
  };
  assert.equal(errorOf(request, proofWith(0x1d)), 'ok');
  for (const flags of [0x00, 0x01, 0x04, 0x15]) {
    assert.equal(errorOf(request, proofWith(flags)), 'invalid_proof', `flags ${String(flags)}`);
  }
});

test('a JubJub grantee proves with its key signature only, which is passed on', () => {
  const request = param({
    ...dapp.request,
    grantee: { scheme: 'schnorr_jubjub', pk: '0'.repeat(128) },
  });
  const key_signature = 'ab'.repeat(96);
  const result = verifyBrowserOriginProof(
    request,
    encodeGrantProof({ type: 'signature', key_signature }),
  );
  assert.ok(result.ok);
  assert.equal(hex(result.keySignature ?? new Uint8Array()), key_signature);
  assert.deepEqual(result.rpIdHash, new Uint8Array(32));
  const errorOfOrigin = (proof: string) => {
    const checked = verifyBrowserOriginProof(request, proof);
    return checked.ok ? 'ok' : checked.error;
  };
  // A WebAuthn assertion cannot stand in for the key signature.
  assert.equal(errorOfOrigin(validProof), 'invalid_proof');
  const k1 = encodeGrantProof({ type: 'signature', key_signature: 'ab'.repeat(64) });
  assert.equal(errorOfOrigin(k1), 'invalid_request');
});

test('a granted answer round-trips through the fragment, and a repeated or bad member is refused', () => {
  const decoded = decodeGrantRequest(dapp.request_param, {
    members: ['redirect_uri', 'state'],
    read: () => ({}),
  });
  assert.ok(decoded.ok);
  const [grant] = decoded.request.grants;
  assert.ok(grant);
  const granted = {
    state: dapp.request.state as string,
    iss: 'https://passport.example',
    result: 'granted',
    chain: 'midnight:preprod',
    account: 'aa'.repeat(32),
    grant_id: 'bb'.repeat(32),
    scope_salt: 'cc'.repeat(32),
    grant,
  } as const;
  const url = grantResponseUrl('https://bank.example/cb', granted);
  assert.ok(url.startsWith('https://bank.example/cb#v=2.0&state='));
  const { hash } = new URL(url);
  assert.deepEqual(readGrantResponse(hash), granted);
  assert.equal(readGrantResponse(hash.replace('v=2.0&', '')), undefined);
  assert.equal(readGrantResponse(`${hash}&grant_id=${'dd'.repeat(32)}`), undefined);
  assert.equal(
    readGrantResponse(hash.replace(/scope=[^&]*/, `scope=${param({ slot: 0, scope: ['x'] })}`)),
    undefined,
  );
  const denied = {
    state: granted.state,
    iss: 'https://passport.example',
    result: 'denied',
    error: 'access_denied',
  } as const;
  assert.deepEqual(
    readGrantResponse(new URL(grantResponseUrl('https://bank.example/cb', denied)).hash),
    denied,
  );
});
