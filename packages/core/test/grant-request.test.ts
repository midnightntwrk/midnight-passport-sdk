import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { jubjub } from '@noble/curves/misc.js';
import { p256 } from '@noble/curves/nist.js';
import {
  checkAgentGrantRequest,
  checkBrowserGrantRequest,
  jubjubDigestSign,
  jubjubWireKey,
  JUBJUB_ORDER,
} from '@midnight-ntwrk/mn-passport-core';
import {
  encodeGrantProof,
  webauthnGrantProof,
  grantRequestDigest,
  parseAgentGrantLink,
} from '@midnight-ntwrk/mn-passport-protocol';
import { JUBJUB_GENERATOR } from '../dist/keys/challenge.js';
import { jubjubDigestSignatureValid } from '../dist/keys/grant-request.js';

interface Vectors {
  readonly agent_request: {
    readonly sk_le: string;
    readonly now: number;
    readonly request: string;
    readonly proof: string;
    readonly link: string;
    readonly request_digest: string;
    readonly key_signature: string;
  };
  readonly ows_offchain: {
    readonly pk: string;
    readonly request_digest: string;
    readonly signatures: readonly string[];
  };
}

const vectors = JSON.parse(
  readFileSync(
    new URL('../test/fixtures/agent-grant-request-vectors.json', import.meta.url),
    'utf8',
  ),
) as Vectors;
const vector = vectors.agent_request;
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex');
const le = (data: Uint8Array) => data.reduceRight((v, b) => (v << 8n) | BigInt(b), 0n);
const le32 = (v: bigint) =>
  Uint8Array.from({ length: 32 }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));
const wire = (point: typeof JUBJUB_GENERATOR) => {
  const { x, y } = point.toAffine();
  return Uint8Array.from([...le32(x), ...le32(y)]);
};
const param = (value: unknown, space?: number) =>
  Buffer.from(JSON.stringify(value, null, space)).toString('base64url');
const SK = le(bytes(vector.sk_le));
const PK = hex(wire(JUBJUB_GENERATOR.multiply(SK)));
const body = JSON.parse(Buffer.from(vector.request, 'base64url').toString()) as Record<
  string,
  unknown
>;
const IAT = body.iat as number;
const EXP = body.exp as number;

/** Signs as an agent: `s = k + c·sk`. `forge` signs for a weak key with no secret: `s = k`. */
function signed(
  options: {
    readonly pk?: string;
    readonly forge?: (c: bigint) => boolean;
    readonly extra?: Record<string, unknown>;
  } = {},
) {
  const pk = options.pk ?? PK;
  const request = param({ ...body, grantee: { scheme: 'schnorr_jubjub', pk }, ...options.extra });
  const digest = grantRequestDigest(request);
  for (let k = 2n; ; k++) {
    const R = wire(JUBJUB_GENERATOR.multiply(k));
    const c = le(sha256(Uint8Array.from([...R, ...bytes(pk), ...digest]))) % JUBJUB_ORDER;
    if (options.forge !== undefined && !options.forge(c)) continue;
    const s = options.forge === undefined ? (k + c * SK) % JUBJUB_ORDER : k;
    const keySignature = Uint8Array.from([...R, ...le32(s)]);
    const proof = encodeGrantProof({ type: 'signature', key_signature: hex(keySignature) });
    return { request, proof, keySignature };
  }
}

const errorOf = (r: { request: string; proof: string }, now = vector.now) => {
  const result = checkAgentGrantRequest(r.request, r.proof, now);
  return result.ok ? 'ok' : result.error;
};

describe('the agent request vector', () => {
  test('read from its link, it verifies over the digest of the text as sent', () => {
    const fromLink = parseAgentGrantLink(vector.link);
    assert.deepEqual(fromLink, { request: vector.request, proof: vector.proof });
    assert.equal(hex(grantRequestDigest(vector.request)), vector.request_digest);
    const result = checkAgentGrantRequest(vector.request, vector.proof, vector.now);
    assert.ok(result.ok);
    assert.equal(result.request.client_id, 'rdns:com.example.rebalancer');
    assert.deepEqual(result.request.grantee, { scheme: 'schnorr_jubjub', pk: PK });
  });

  test('the same object serialized again is a different request', () => {
    assert.equal(errorOf({ request: param(body, 1), proof: vector.proof }), 'invalid_proof');
  });
});

test('OWS off-chain signatures verify, and not over another digest', () => {
  const { pk, request_digest, signatures } = vectors.ows_offchain;
  for (const signature of signatures) {
    assert.ok(jubjubDigestSignatureValid(bytes(pk), bytes(request_digest), bytes(signature)));
    const other = bytes(request_digest);
    other[0] = (other[0] ?? 0) ^ 1;
    assert.ok(!jubjubDigestSignatureValid(bytes(pk), other, bytes(signature)));
  }
});

describe('the self-signature', () => {
  test('refuses s + r_J, which is the same signature unreduced', () => {
    const { request, keySignature } = signed();
    const s = le(keySignature.subarray(64)) + JUBJUB_ORDER;
    assert.ok(s < 2n ** 256n);
    const wide = hex(Uint8Array.from([...keySignature.subarray(0, 64), ...le32(s)]));
    const proof = encodeGrantProof({ type: 'signature', key_signature: wide });
    assert.equal(errorOf({ request, proof }), 'invalid_proof');
  });

  test('refuses a forged signature for the identity key or a small-order key', () => {
    const p = jubjub.Point.CURVE().p;
    const identity = hex(Uint8Array.from([...le32(0n), ...le32(1n)]));
    const orderTwo = hex(Uint8Array.from([...le32(0n), ...le32(p - 1n)]));
    assert.equal(errorOf(signed({ pk: identity, forge: () => true })), 'invalid_proof');
    assert.equal(errorOf(signed({ pk: orderTwo, forge: (c) => c % 2n === 0n })), 'invalid_proof');
  });

  test('a signature by another key does not verify', () => {
    const other = hex(wire(JUBJUB_GENERATOR.multiply(SK + 1n)));
    const { request } = signed({ pk: other });
    assert.equal(errorOf({ request, proof: vector.proof }), 'invalid_proof');
  });

  test('a WebAuthn proof or a k1-length signature is refused', () => {
    const webauthn = encodeGrantProof({
      type: 'webauthn',
      client_data_json: 'e30',
      authenticator_data: 'AA',
      signature: 'AA',
      key_signature: vector.key_signature,
    });
    assert.equal(errorOf({ request: vector.request, proof: webauthn }), 'invalid_proof');
    const short = encodeGrantProof({ type: 'signature', key_signature: 'ab'.repeat(64) });
    assert.equal(errorOf({ request: vector.request, proof: short }), 'invalid_proof');
  });
});

test('the request is valid from iat to exp, both included', () => {
  assert.equal(errorOf(vector, IAT), 'ok');
  assert.equal(errorOf(vector, EXP), 'ok');
  assert.equal(errorOf(vector, IAT - 1), 'invalid_request');
  assert.equal(errorOf(vector, EXP + 1), 'invalid_request');
  assert.equal(errorOf(vector, Number.NaN), 'invalid_request');
});

const be = (data: Uint8Array) => Uint8Array.from(data).reverse();

test('a digest signature verifies under the wire key of the same secret', () => {
  const secret = be(bytes(vector.sk_le));
  assert.equal(hex(jubjubWireKey(secret)), PK);
  const digest = bytes(vector.request_digest);
  const signature = jubjubDigestSign(secret, digest, (n) =>
    crypto.getRandomValues(new Uint8Array(n)),
  );
  assert.ok(jubjubDigestSignatureValid(bytes(PK), digest, signature));
});

describe('a browser request for a JubJub key', () => {
  const origin = 'https://bank.example';
  /** A request on `origin` with a companion assertion, and the JubJub key's signature by `signer`. */
  function browserRequest(signer = be(bytes(vector.sk_le))) {
    const request = param({
      ...body,
      client_id: origin,
      redirect_uri: `${origin}/cb`,
      state: 'A'.repeat(22),
      grantee: { scheme: 'schnorr_jubjub', pk: PK },
    });
    const digest = grantRequestDigest(request);
    const challenge = Buffer.from(digest).toString('base64url');
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
    const authenticatorData = Uint8Array.from([
      ...sha256(Buffer.from('bank.example')),
      5,
      0,
      0,
      0,
      1,
    ]);
    const companion = p256.utils.randomSecretKey();
    const message = Uint8Array.from([...authenticatorData, ...sha256(clientDataJSON)]);
    const signature = p256.sign(message, companion, { format: 'der' });
    const sec1 = p256.getPublicKey(companion, false);
    const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
    const proof = encodeGrantProof({
      ...webauthnGrantProof({ clientDataJSON, authenticatorData, signature }),
      credential_pk: hex(
        Uint8Array.from([...sec1.slice(1, 33).reverse(), ...sec1.slice(33).reverse()]),
      ),
      key_signature: hex(jubjubDigestSign(signer, digest, random)),
    });
    return { request, proof };
  }
  const errorAt = (r: { request: string; proof: string }, now: number, referrer = `${origin}/`) => {
    const result = checkBrowserGrantRequest(r.request, r.proof, now, referrer);
    return result.ok ? 'ok' : result.error;
  };

  test('passes with both signatures, inside its window only', () => {
    const made = browserRequest();
    const checked = checkBrowserGrantRequest(made.request, made.proof, IAT, `${origin}/shop?x=1`);
    assert.ok(checked.ok);
    // The grant of a JubJub key commits no RP.
    assert.deepEqual(checked.rpIdHash, new Uint8Array(32));
    assert.equal(errorAt(made, EXP + 1), 'invalid_request');
  });

  // Anyone can sign client data that names the origin, so only the browser's referrer shows it.
  test('a request that another site or no site sent is origin_mismatch', () => {
    const made = browserRequest();
    assert.equal(errorAt(made, IAT, 'https://evil.example/'), 'origin_mismatch');
    assert.equal(errorAt(made, IAT, 'https://shop.bank.example/'), 'origin_mismatch');
    assert.equal(errorAt(made, IAT, ''), 'origin_mismatch');
  });

  test('a key signature by another JubJub key is invalid_proof', () => {
    const other = be(le32(SK + 1n));
    assert.equal(errorAt(browserRequest(other), IAT), 'invalid_proof');
  });
});
