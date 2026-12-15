import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSignIn,
  formatSignInMessage,
  signInDigest,
  type SignInMessage,
} from '@midnight-ntwrk/mn-passport-protocol';

const ACCOUNT = '0f1e2d3c4b5a69788796a5b4c3d2e1f000112233445566778899aabbccddeeff';

const FIELDS: SignInMessage = {
  domain: 'dapp.example',
  account: ACCOUNT,
  uri: 'https://dapp.example/login',
  chainId: 'midnight:preview',
  nonce: 'Zq3xT9vLm2Kp8RwY4sNb7H',
  issuedAt: '2026-12-02T10:00:00Z',
  expirationTime: '2026-12-02T10:05:00Z',
};

const TEXT = `dapp.example wants you to sign in with your Midnight account:
${ACCOUNT}

URI: https://dapp.example/login
Version: 1
Chain ID: midnight:preview
Nonce: Zq3xT9vLm2Kp8RwY4sNb7H
Issued At: 2026-12-02T10:00:00Z
Expiration Time: 2026-12-02T10:05:00Z`;

// Computed outside the SDK with Python hashlib. A new sign-in tag needs a new vector.
const DIGEST = '20ebb9b2f1c5f31fc032b836b71c015092138da4cfe65445176e3768177d53e2';

const ISSUED = Date.parse(FIELDS.issuedAt);
const EXPECTED = {
  origin: 'https://dapp.example',
  chainId: 'midnight:preview',
  now: ISSUED + 30_000,
  toleranceMs: 60_000,
};
const NAMES = {
  resolve: (name: string): Promise<string> =>
    Promise.resolve(name === 'alice.night' ? ACCOUNT : 'aa'.repeat(32)),
};
const VERSION = { major: 2, minor: 0 };

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const check = (message: string, expected = EXPECTED, name = 'alice.night') =>
  checkSignIn({ version: VERSION, message, name }, expected, NAMES);

test('the vector: the fields give the exact text and the digest', async () => {
  assert.equal(formatSignInMessage(FIELDS), TEXT);
  assert.equal(hex(await signInDigest(FIELDS)), DIGEST);
});

test('a dApp accepts the vector and gets the account, the name, the nonce, and the digest', async () => {
  const result = await check(TEXT);
  assert.ok(result.ok);
  assert.equal(result.account, ACCOUNT);
  assert.equal(result.name, 'alice.night');
  assert.equal(result.nonce, FIELDS.nonce);
  assert.equal(hex(result.digest), DIGEST);
});

test('a text that is not the exact layout is malformed', async () => {
  for (const text of [
    TEXT.replaceAll('\n', '\r\n'),
    `${TEXT}\n`,
    `${TEXT}\nResources: https://evil.example`,
    TEXT.replace(
      'Version: 1\nChain ID: midnight:preview',
      'Chain ID: midnight:preview\nVersion: 1',
    ),
    TEXT.replace('URI: ', 'URI:  '),
    TEXT.replace(FIELDS.nonce, FIELDS.nonce.slice(1)),
    TEXT.replace('2026-12-02T10:00', '2026-02-30T10:00'),
    TEXT.replace('At: 2026-12-02T10:00', 'At: 2026-12-02T10:06'),
    TEXT.replace('https://dapp.example/login', 'https://evil@dapp.example/login'),
    TEXT.replace(ACCOUNT, ACCOUNT.toUpperCase()),
  ]) {
    assert.deepEqual(await check(text), { ok: false, reason: 'malformed' }, text);
  }
});

test('a message for another site, chain, or time is refused', async () => {
  const cases: [Partial<SignInMessage>, string][] = [
    [{ domain: 'dapp.example.evil.com', uri: 'https://dapp.example.evil.com/' }, 'domain'],
    [{ domain: 'evil.example' }, 'domain'],
    [{ uri: 'http://dapp.example/' }, 'uri'],
    [{ uri: 'https://dapp.example:8443/' }, 'uri'],
    [{ chainId: 'midnight:mainnet' }, 'chain'],
  ];
  for (const [change, reason] of cases) {
    const text = formatSignInMessage({ ...FIELDS, ...change });
    assert.deepEqual(await check(text), { ok: false, reason }, text);
  }
  const at = (now: number) => ({ ...EXPECTED, now });
  assert.deepEqual(await check(TEXT, at(ISSUED + 60_001)), { ok: false, reason: 'issued-at' });
  assert.deepEqual(await check(TEXT, at(ISSUED - 60_001)), { ok: false, reason: 'issued-at' });
  const late = { ...EXPECTED, now: Date.parse(FIELDS.expirationTime), toleranceMs: 600_000 };
  assert.deepEqual(await check(TEXT, late), { ok: false, reason: 'expired' });
});

test('a name that points to another account is refused', async () => {
  assert.deepEqual(await check(TEXT, EXPECTED, 'mallory.night'), { ok: false, reason: 'name' });
});

test('another major is refused before the text is read', async () => {
  for (const version of [
    { major: 3, minor: 0 },
    { major: 1, minor: 0 },
  ]) {
    const result = await checkSignIn(
      { version, message: TEXT, name: 'alice.night' },
      EXPECTED,
      NAMES,
    );
    assert.deepEqual(result, { ok: false, reason: 'version' });
  }
});

test('a newer minor is refused before the sign-in text is interpreted', async () => {
  const newer = { major: 2, minor: 1 };
  const read = (message: string) =>
    checkSignIn({ version: newer, message, name: 'alice.night' }, EXPECTED, NAMES);
  assert.deepEqual(await read(TEXT), { ok: false, reason: 'version' });
  assert.deepEqual(await read(`${TEXT}\nResources: x`), { ok: false, reason: 'version' });
  assert.deepEqual(await check(`${TEXT}\nResources: x`), { ok: false, reason: 'malformed' });
});

test('an expected origin with a path throws, so it cannot refuse every sign-in quietly', async () => {
  await assert.rejects(check(TEXT, { ...EXPECTED, origin: 'https://dapp.example/' }), RangeError);
});

test('a NaN time input throws instead of skipping the time checks', async () => {
  await assert.rejects(check(TEXT, { ...EXPECTED, now: Date.parse('not a date') }), RangeError);
  await assert.rejects(check(TEXT, { ...EXPECTED, toleranceMs: NaN }), RangeError);
  await assert.rejects(check(TEXT, { ...EXPECTED, toleranceMs: Infinity }), RangeError);
});
