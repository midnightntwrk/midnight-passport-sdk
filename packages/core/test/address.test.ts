import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddressError,
  encodePaymentAddress,
  fromHex,
  parsePaymentAddress,
  toHex,
} from '@midnight-ntwrk/mn-passport-core';

// From the encoder of @midnightntwrk/wallet-sdk-address-format 4.0.1.
const COIN_KEY = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const ENCRYPTION_KEY = 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf';
const USER = '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f';
const SHIELDED = {
  undeployed:
    'mn_shield-addr_undeployed1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rus2pgdz5wj2tf484z5642av4kh2lv93k2emfddkk7utnw4mhj7ma0cc37htx',
  mainnet:
    'mn_shield-addr1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rus2pgdz5wj2tf484z5642av4kh2lv93k2emfddkk7utnw4mhj7ma0cvmju7k',
};
const UNSHIELDED = {
  preview: 'mn_addr_preview1gpq5ys6yg4rywjzfff95cn2wfag9z5jn2324v46ct9d9khzate0stau5ek',
  mainnet: 'mn_addr1gpq5ys6yg4rywjzfff95cn2wfag9z5jn2324v46ct9d9khzate0ssgkkfu',
};
const COIN_KEY_ONLY =
  'mn_shield-cpk_undeployed1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5z5tpwxqergd3c8g7rusq9al5pj';
const SHIELDED_63_BYTES =
  'mn_shield-addr_undeployed1qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswgm5tpq';

const refused = (reason: string) => (e: unknown) =>
  e instanceof AddressError && e.reason === reason;

test('a shielded address gives both halves, on its own network only', () => {
  for (const [network, text] of Object.entries(SHIELDED)) {
    for (const spelling of [text, text.toUpperCase()]) {
      const parsed = parsePaymentAddress(spelling, network, 'shielded');
      assert.equal(toHex(parsed.coinPublicKey), COIN_KEY);
      assert.equal(toHex(parsed.encryptionPublicKey), ENCRYPTION_KEY);
    }
  }
  assert.throws(
    () => parsePaymentAddress(SHIELDED.undeployed, 'preview', 'shielded'),
    refused('network'),
  );
  assert.throws(
    () => parsePaymentAddress(SHIELDED.mainnet, 'undeployed', 'shielded'),
    refused('network'),
  );
});

test('an unshielded address gives its 32 bytes, and is refused where a shielded one is needed', () => {
  assert.equal(
    toHex(parsePaymentAddress(UNSHIELDED.preview, 'preview', 'unshielded').address),
    USER,
  );
  assert.equal(
    toHex(parsePaymentAddress(UNSHIELDED.mainnet, 'mainnet', 'unshielded').address),
    USER,
  );
  assert.throws(
    () => parsePaymentAddress(UNSHIELDED.preview, 'preview', 'shielded'),
    refused('kind'),
  );
  assert.throws(
    () => parsePaymentAddress(SHIELDED.mainnet, 'mainnet', 'unshielded'),
    refused('kind'),
  );
  assert.throws(
    () => parsePaymentAddress(COIN_KEY_ONLY, 'undeployed', 'shielded'),
    refused('kind'),
  );
});

test('an account contract address is refused as a payment target', () => {
  for (const text of [USER, `0x${USER}`, USER.toUpperCase()]) {
    for (const want of ['shielded', 'unshielded'] as const) {
      assert.throws(() => parsePaymentAddress(text, 'preview', want), refused('account'));
    }
  }
});

test('a damaged address is malformed, never a key', () => {
  const flipped = `${SHIELDED.undeployed.slice(0, -1)}${SHIELDED.undeployed.endsWith('x') ? 'y' : 'x'}`;
  const mixed = `${SHIELDED.mainnet.slice(0, 20).toUpperCase()}${SHIELDED.mainnet.slice(20)}`;
  for (const text of [
    flipped,
    mixed,
    SHIELDED_63_BYTES,
    '',
    'mn_addr1',
    `${USER}00`,
    ' ' + UNSHIELDED.preview,
  ]) {
    assert.throws(
      () => parsePaymentAddress(text, 'undeployed', 'shielded'),
      refused('malformed'),
      text,
    );
  }
});

test('the encoder writes what the wallet SDK writes', () => {
  const keys = {
    kind: 'shielded',
    coinPublicKey: fromHex(COIN_KEY) ?? assert.fail(),
    encryptionPublicKey: fromHex(ENCRYPTION_KEY) ?? assert.fail(),
  } as const;
  for (const [network, text] of Object.entries(SHIELDED)) {
    assert.equal(encodePaymentAddress(keys, network), text);
  }
  const user = { kind: 'unshielded', address: fromHex(USER) ?? assert.fail() } as const;
  for (const [network, text] of Object.entries(UNSHIELDED)) {
    assert.equal(encodePaymentAddress(user, network), text);
  }
});
