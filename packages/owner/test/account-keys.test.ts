import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  type webcrypto,
} from 'node:crypto';
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  AuthorityKey,
  createViewingKey,
  openViewingKey,
  prfInputs,
  rewrapUnderPrf,
  takePrf,
} from '../dist/kernel/account-keys.js';
import { TemporaryBootKey } from '../dist/kernel/boot-key.js';
import { memoryDeviceKeys } from './fake-chain.js';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const prf = (seed: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => i + seed);

// Computed with Python's hashlib, not with this code.
test('the PRF inputs match an independent SHA-256', async () => {
  const inputs = await prfInputs();
  assert.equal(
    hex(inputs.first),
    'e05456bae0f8dda3bed99b162f9ad997f67d94d57aaa2674d748e533ba2120b4',
  );
  assert.equal(
    hex(inputs.second),
    'e89bfe94ccc843063315962a9d95df63cf88b1989cce7b6461982a610dc7b25c',
  );
});

// A stored wrap must stay readable, so its format is checked with node:crypto.
test('the authority wrap is AES-256-GCM under an HKDF key, and a zero scalar is drawn again', async () => {
  const secret = new Uint8Array(32).fill(7);
  const draws = [new Uint8Array(32), secret.slice()];
  const { key, wrapped } = await AuthorityKey.create(
    ledger,
    prf(0),
    () => draws.shift() ?? assert.fail('a third draw'),
  );
  assert.equal(
    key.verifyingKey.value,
    ledger.signatureVerifyingKey({ tag: 'schnorr', value: hex(secret) }).value,
  );
  const wrap = Buffer.from(wrapped.wrap);
  assert.equal(wrap[0], 1);
  const aes = hkdfSync(
    'sha256',
    prf(0),
    new Uint8Array(0),
    'midnight:passport:authority:wrap:v1',
    32,
  );
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(aes), wrap.subarray(1, 13));
  decipher.setAAD(wrapped.publicKey);
  decipher.setAuthTag(wrap.subarray(-16));
  assert.equal(
    hex(Buffer.concat([decipher.update(wrap.subarray(13, -16)), decipher.final()])),
    hex(secret),
  );
});

test('an authority key is new for each account, and its wrap opens only with its PRF output and public key', async () => {
  const input = prf(0);
  const { key, wrapped } = await AuthorityKey.create(ledger, input);
  assert.ok(input.every((b) => b === 0));
  const data = Uint8Array.of(1, 2, 3);
  assert.ok(ledger.verifySignature(key.verifyingKey, data, key.sign(data)));
  key.requireCommittee([key.verifyingKey]);

  const opened = await AuthorityKey.open(ledger, prf(0), wrapped);
  assert.equal(opened?.verifyingKey.value, key.verifyingKey.value);
  assert.equal(await AuthorityKey.open(ledger, prf(1), wrapped), undefined);

  const other = await AuthorityKey.create(ledger, prf(0));
  assert.notEqual(other.key.verifyingKey.value, key.verifyingKey.value);
  assert.throws(() => other.key.requireCommittee([key.verifyingKey]), {
    code: 'AUTHORITY_KEY_MISMATCH',
  });
  const moved = { ...wrapped, publicKey: other.wrapped.publicKey };
  assert.equal(await AuthorityKey.open(ledger, prf(0), moved), undefined);
  key.dispose();
  assert.throws(() => key.sign(data));
});

test('a PRF result without user verification or without an output is refused', () => {
  const unverified = { first: prf(0), second: prf(1), userVerified: false };
  assert.throws(() => takePrf(unverified, 'first'), { code: 'PRF_UNAVAILABLE' });
  // A refused result is not read again, so neither output may keep its bytes.
  assert.deepEqual([unverified.first, unverified.second], [new Uint8Array(32), new Uint8Array(32)]);
  assert.throws(() => takePrf({ first: prf(0), userVerified: true }, 'second'), {
    code: 'PRF_UNAVAILABLE',
  });
});

test('the viewing wrap opens only with its PRF output and its public key', async () => {
  let held: Uint8Array | undefined;
  const key = await createViewingKey(prf(0), (secret) => {
    held = secret.slice();
  });
  assert.ok(held);
  // The held bytes are the private half of the constructor's public key.
  const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), held]);
  const pub = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
  assert.equal(hex(pub.export({ format: 'der', type: 'spki' }).subarray(-32)), hex(key.publicKey));

  assert.deepEqual(await openViewingKey(prf(0), key), held);
  assert.equal(await openViewingKey(prf(1), key), undefined);
  const otherPublic = { ...key, publicKey: new Uint8Array(32) };
  assert.equal(await openViewingKey(prf(0), otherPublic), undefined);
});

// Opened with node:crypto, so that the check does not trust the code under test.
function openWrap(
  output: Uint8Array,
  info: string,
  key: { publicKey: Uint8Array; wrap: Uint8Array },
) {
  const aes = Buffer.from(hkdfSync('sha256', output, new Uint8Array(0), info, 32));
  const wrap = Buffer.from(key.wrap);
  const decipher = createDecipheriv('aes-256-gcm', aes, wrap.subarray(1, 13));
  decipher.setAAD(key.publicKey);
  decipher.setAuthTag(wrap.subarray(-16));
  return hex(Buffer.concat([decipher.update(wrap.subarray(13, -16)), decipher.final()]));
}

test('the device wraps move under the PRF, each to its own output and tag, and each still opens to its key', async () => {
  const device = await memoryDeviceKeys().create('birth');
  const secret = new Uint8Array(32).fill(7);
  const { wrapped: authority } = await AuthorityKey.create(ledger, device, () => secret.slice());
  let viewingSecret = '';
  const viewing = await createViewingKey(device, (held) => (viewingSecret = hex(held)));
  // The stub point has the scalar as its x, so the opened scalar must equal x.
  const circuits = {
    compute_public_point_with_jubjub: (s: bigint) => ({ x: s, y: s + 1n }),
    challenge_signed_boot_jubjub: () => new Uint8Array(32),
  };
  const temporaryKey = TemporaryBootKey.create(circuits, (n) => new Uint8Array(n).fill(3));
  const temporary = await temporaryKey.wrap(device);

  const moved = await rewrapUnderPrf(
    device,
    { first: prf(0), second: prf(1), userVerified: true },
    { authority, viewing, temporary },
  );
  assert.equal(
    openWrap(prf(0), 'midnight:passport:authority:wrap:v1', moved.authority),
    hex(secret),
  );
  assert.equal(
    hex(moved.authority.publicKey),
    ledger.signatureVerifyingKey({ tag: 'schnorr', value: hex(secret) }).value,
  );
  assert.equal(openWrap(prf(1), 'midnight:passport:viewing:wrap:v1', moved.viewing), viewingSecret);
  assert.equal(
    openWrap(prf(0), 'midnight:passport:temporary:wrap:v1', moved.temporary),
    hex(moved.temporary.publicKey.subarray(0, 32)),
  );
  assert.equal(
    BigInt(`0x${hex(moved.temporary.publicKey.subarray(0, 32))}`),
    temporaryKey.publicKey.x,
  );
});

test('a device wrap binds its ASCII tag, then its public key, so it opens under no other tag', async () => {
  const keys = new Map<string, webcrypto.CryptoKey>();
  const { wrapped } = await AuthorityKey.create(
    ledger,
    await memoryDeviceKeys(keys).create('birth'),
  );
  const device = keys.get('birth');
  assert.ok(device);
  const open = (tag: string) =>
    crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: wrapped.wrap.subarray(1, 13),
        additionalData: Buffer.concat([Buffer.from(tag, 'ascii'), wrapped.publicKey]),
      },
      device,
      wrapped.wrap.subarray(13),
    );
  await open('midnight:passport:authority:wrap:v1');
  await assert.rejects(open('midnight:passport:viewing:wrap:v1'));
});

test('a device key that opens no wrap is lost, and one that can leave Web Crypto is refused', async () => {
  const keys = memoryDeviceKeys();
  const { wrapped } = await AuthorityKey.create(ledger, await keys.create('a'));
  const wraps = { authority: wrapped, viewing: wrapped, temporary: wrapped };
  const result = { first: prf(0), second: prf(1), userVerified: true };
  await assert.rejects(rewrapUnderPrf(await keys.create('b'), result, wraps), {
    code: 'DEVICE_KEY_LOST',
  });
  const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
  ]);
  await assert.rejects(AuthorityKey.create(ledger, extractable), TypeError);
});
