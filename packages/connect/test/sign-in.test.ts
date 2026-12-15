import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSignInAnswer, signInUrl } from '@midnight-ntwrk/mn-passport-connect';

const ask = {
  domain: 'dapp.example',
  uri: 'https://dapp.example/',
  chainId: 'midnight:undeployed',
  nonce: 'a'.repeat(32),
  issuedAt: '2026-12-09T12:00:00Z',
  expirationTime: '2026-12-09T12:05:00Z',
};
const sent = {
  version: { major: 1, minor: 0 },
  message: 'dapp.example wants you to sign in',
  name: 'alice.passport.night',
  signature: 'ab'.repeat(64),
  authenticatorData: 'cd'.repeat(37),
  clientDataJSON: '7b7d',
};
const answer = (fields: Record<string, unknown>) =>
  `#${new URLSearchParams({ signin: JSON.stringify(fields) }).toString()}`;

test('the sign-in URL carries only the ask and the redirect, in the fragment', () => {
  const url = signInUrl(
    'https://passport.example',
    { ...ask, account: 'ac'.repeat(32) } as typeof ask,
    'https://dapp.example/signed-in',
  );
  const page = new URL(url);
  const params = new URLSearchParams(page.hash.slice(1));
  page.hash = '';
  assert.equal(page.href, 'https://passport.example/signin');
  assert.deepEqual([...params.keys()].sort(), ['redirect_uri', 'signin']);
  assert.equal(params.get('redirect_uri'), 'https://dapp.example/signed-in');
  assert.deepEqual(JSON.parse(params.get('signin') ?? ''), ask);
});

test('a signed answer reads as the sign-in and the assertion bytes', () => {
  assert.deepEqual(readSignInAnswer(answer(sent)), {
    result: 'signed',
    signIn: { version: sent.version, message: sent.message, name: sent.name },
    assertion: {
      scheme: 'p256',
      signature: new Uint8Array(64).fill(0xab),
      authenticatorData: new Uint8Array(37).fill(0xcd),
      clientDataJSON: Uint8Array.of(0x7b, 0x7d),
    },
  });
});

test('a declined sign-in reads as its error code', () => {
  assert.deepEqual(readSignInAnswer('#error=access_denied'), {
    result: 'error',
    error: 'access_denied',
  });
});

test('an answer with a missing, empty, or bad field is not an answer', () => {
  for (const fields of [
    { ...sent, signature: undefined },
    { ...sent, signature: '' },
    { ...sent, authenticatorData: 'xyz' },
    { ...sent, version: 1 },
    { ...sent, name: undefined },
  ]) {
    assert.equal(readSignInAnswer(answer(fields)), undefined, JSON.stringify(fields));
  }
  assert.equal(readSignInAnswer('#signin=not-json'), undefined);
  assert.equal(readSignInAnswer(''), undefined);
});
