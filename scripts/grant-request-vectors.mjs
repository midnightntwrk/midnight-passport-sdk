#!/usr/bin/env node
// Uses node:crypto only, so the vectors do not come from the code they test.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const TAG = 'midnight:passport:grant:request:v1';
const ORIGIN = 'https://bank.example';
// The order of the P-256 group.
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const sha256 = (/** @type {Buffer} */ data) => createHash('sha256').update(data).digest();
const b64u = (/** @type {Buffer | string} */ data) => Buffer.from(data).toString('base64url');
/** @param {unknown} value @param {number} [space] */
const json = (value, space) => b64u(JSON.stringify(value, null, space));
function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const wire = (/** @type {string | undefined} */ c) =>
    Buffer.from(c ?? '', 'base64url')
      .reverse()
      .toString('hex');
  return { privateKey, pk: wire(x) + wire(y) };
}

/** @param {Buffer} der @returns {Buffer} */
function highS(der) {
  const rLength = der[3] ?? 0;
  const r = der.subarray(4, 4 + rLength);
  const s = BigInt(`0x${der.subarray(6 + rLength).toString('hex')}`);
  const high = s > N / 2n ? s : N - s;
  let sBytes = Buffer.from(high.toString(16).padStart(64, '0'), 'hex');
  if ((sBytes[0] ?? 0) & 0x80) sBytes = Buffer.concat([Buffer.of(0), sBytes]);
  const body = Buffer.concat([Buffer.of(2, r.length), r, Buffer.of(2, sBytes.length), sBytes]);
  return Buffer.concat([Buffer.of(0x30, body.length), body]);
}

const signer = keyPair();
const other = keyPair();
const now = 1790000000;
const request = {
  v: { major: 2, minor: 0 },
  chain: 'midnight:preprod',
  aud: 'https://passport.example',
  iat: now,
  exp: now + 600,
  client_id: ORIGIN,
  redirect_uri: `${ORIGIN}/passport/callback`,
  grantee: { scheme: 'ecdsa_secp256r1_webauthn', pk: signer.pk },
  grants: [
    {
      slot: 0,
      scope: ['midnight:account:withdraw_unshielded'],
      bounds: {
        color: '00'.repeat(32),
        per_call_cap: '100',
        cap: '1000',
        max_coin_value: '100',
        expires_at: 0,
        recipient: null,
      },
    },
  ],
  state: b64u(randomBytes(24)),
  nonce: randomBytes(32).toString('hex'),
};

const digestOf = (/** @type {string} */ param) => {
  const tag = Buffer.alloc(64);
  tag.write(TAG, 'ascii');
  return sha256(Buffer.concat([tag, Buffer.from(param, 'ascii')]));
};

/**
 * @param {string} param
 * @param {{ origin?: string, challenge?: Buffer, rpId?: string, flags?: number, key?: typeof signer, s?: 'high' }} [change]
 */
function assertion(param, change = {}) {
  const clientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: b64u(change.challenge ?? digestOf(param)),
      origin: change.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  );
  const authData = Buffer.concat([
    sha256(Buffer.from(change.rpId ?? 'bank.example')),
    Buffer.of(change.flags ?? 0x05, 0, 0, 0, 0),
  ]);
  const message = Buffer.concat([authData, sha256(clientData)]);
  const der = sign('sha256', message, (change.key ?? signer).privateKey);
  return { clientData, authData, signature: change.s === 'high' ? highS(der) : der };
}

const proofOf = (/** @type {ReturnType<typeof assertion>} */ a) =>
  json({
    type: 'webauthn',
    client_data_json: b64u(a.clientData),
    authenticator_data: b64u(a.authData),
    signature: b64u(a.signature),
  });

const param = json(request);
const valid = assertion(param);
/** @param {Record<string, unknown>} object @param {Parameters<typeof assertion>[1]} [change] */
const signed = (object, change) => {
  const text = json(object);
  return { request: text, proof: proofOf(assertion(text, change)) };
};

const cases = [
  { name: 'accepted', request: param, proof: proofOf(valid), result: 'ok' },
  { name: 'high S accepted', ...signed(request, { s: 'high' }), result: 'ok' },
  {
    name: 'request bytes changed',
    request: json(request, 1),
    proof: proofOf(valid),
    result: 'invalid_proof',
  },
  {
    name: 'other origin',
    ...signed(request, { origin: 'https://evil.example' }),
    result: 'origin_mismatch',
  },
  {
    name: 'other challenge',
    ...signed(request, { challenge: randomBytes(32) }),
    result: 'invalid_proof',
  },
  { name: 'other RP ID', ...signed(request, { rpId: 'evil.example' }), result: 'invalid_proof' },
  { name: 'extension data', ...signed(request, { flags: 0x85 }), result: 'invalid_proof' },
  { name: 'other signer', ...signed(request, { key: other }), result: 'invalid_proof' },
  {
    name: 'newer major',
    ...signed({ ...request, v: { major: 3, minor: 0 }, audience_v3: [] }),
    result: 'unsupported_version',
  },
  {
    name: 'lower major',
    ...signed({ ...request, v: { major: 1, minor: 0 } }),
    result: 'unsupported_version',
  },
  { name: 'MIP integer version', ...signed({ ...request, v: 1 }), result: 'unsupported_version' },
  {
    name: 'newer minor, known members',
    ...signed({ ...request, v: { major: 2, minor: 1 } }),
    result: 'unsupported_version',
  },
  {
    name: 'newer minor, new member',
    ...signed({ ...request, v: { major: 2, minor: 1 }, audience_v2_1: [] }),
    result: 'unsupported_version',
  },
  {
    name: 'k256 grantee',
    ...signed({
      ...request,
      grantee: { scheme: 'ecdsa_secp256k1_sha256', envelope: 0, pk: signer.pk },
    }),
    result: 'unsupported_scheme',
  },
  {
    name: 'signature proof',
    request: param,
    proof: json({ type: 'signature', key_signature: 'ab'.repeat(64) }),
    result: 'invalid_proof',
  },
  {
    name: 'redirect on another origin',
    ...signed({ ...request, redirect_uri: 'https://bank.example.evil.example/cb' }),
    result: 'invalid_request',
  },
];

const vectors = {
  dapp: {
    request,
    request_param: param,
    digest: digestOf(param).toString('hex'),
    client_data_json: valid.clientData.toString('hex'),
    authenticator_data: valid.authData.toString('hex'),
    signature: valid.signature.toString('hex'),
    rp_id_hash: sha256(Buffer.from('bank.example')).toString('hex'),
  },
  authorizer: cases,
};
const out = new URL(
  '../packages/protocol/test/fixtures/grant-request-vectors.json',
  import.meta.url,
);
writeFileSync(out, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`Wrote ${String(cases.length)} authorizer cases. Run prettier --write on the file.`);
