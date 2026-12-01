import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as midnames from '@midnames/sdk';
import {
  CancelledError,
  InvalidNameError,
  NameNotRegisteredError,
  NameRefusedError,
  NamesUnreachableError,
  UpstreamError,
  isNameLabel,
} from '@midnight-ntwrk/mn-passport-core';
import { createNamesWith } from '../dist/names.js';
import { ACCOUNT, OPTIONS, OTHER, accountName, fakeSdk, type FakeSdk } from './fake-sdk.js';

const NAME = 'alice.passport.night';

function setup(readTimeoutMs?: number) {
  const fake = fakeSdk();
  const names = createNamesWith(async () => fake.sdk, {
    ...OPTIONS,
    ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }),
  });
  return { fake, names };
}

const withCode = (fake: FakeSdk, error: midnames.MidnamesError) => {
  fake.fail = error;
};

test('a name resolves to its contract, read from the configured root with no global state', async () => {
  const { fake, names } = setup();
  fake.names.set(NAME, accountName());
  assert.equal(await names.resolve(NAME), ACCOUNT);
  const [read] = fake.reads;
  assert.equal(read?.rootResolver, OPTIONS.rootResolver);
  assert.equal(read?.networkId, OPTIONS.networkId);
  assert.ok(read?.provider);
});

test('a name that points to a wallet is refused', async () => {
  const { fake, names } = setup();
  fake.names.set(NAME, { ...accountName(), target: { type: 'unshielded', address: OTHER } });
  await assert.rejects(
    names.resolve(NAME),
    (e) => e instanceof NameRefusedError && e.reason === 'not-a-contract',
  );
});

test('each read failure maps to its own error and drops the text, which can hold a URL', async () => {
  const url = 'https://user:secret@indexer.invalid/api';
  const cases: [midnames.MidnamesError, (e: unknown) => boolean][] = [
    [new midnames.DomainNotFoundError(NAME), (e) => e instanceof NameNotRegisteredError],
    [new midnames.NetworkError(`Failed to read ${url}`), (e) => e instanceof NamesUnreachableError],
    [
      new midnames.ResolverCodeMismatchError(OTHER, [], [url], []),
      (e) => e instanceof NameRefusedError && e.reason === 'resolver',
    ],
    // Not "not registered" and not "unreachable": the caller must not offer the name.
    [
      new midnames.NetworkConfigError(url, 'undeployed'),
      (e) => e instanceof UpstreamError && e.sourceCode === 'NETWORK_NOT_CONFIGURED',
    ],
  ];
  for (const [error, expected] of cases) {
    const { fake, names } = setup();
    withCode(fake, error);
    await assert.rejects(names.resolve(NAME), (e) => {
      assert.ok(expected(e), `${error.code} gave ${String(e)}`);
      assert.ok(e instanceof Error && !e.message.includes('indexer.invalid'));
      return true;
    });
  }
});

test('a read with no answer is unreachable after the deadline, and an abort cancels it', async () => {
  const { fake, names } = setup(20);
  fake.hang = true;
  await assert.rejects(names.resolve(NAME), NamesUnreachableError);
  const controller = new AbortController();
  const pending = names.resolve(NAME, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, CancelledError);
});

test('a reverse lookup keeps only the names that still resolve to the account', async () => {
  const { fake, names } = setup();
  fake.names.set(NAME, accountName());
  // The account owns it, but it points elsewhere.
  fake.names.set('bob.passport.night', {
    ...accountName(),
    target: { type: 'contract', address: OTHER },
  });
  fake.names.set('carol.passport.night', accountName(OTHER));
  assert.deepEqual(await names.namesOf(ACCOUNT), [NAME]);
  assert.deepEqual(await names.namesOf('12'.repeat(32)), []);
  withCode(fake, new midnames.NetworkError('down'));
  await assert.rejects(names.namesOf(ACCOUNT), NamesUnreachableError);
});

test('the label rule accepts only labels that the name SDK accepts as they are', () => {
  const labels = [
    'a',
    'a-b',
    '0x',
    'a'.repeat(32),
    'a'.repeat(33),
    '-a',
    'a-',
    'A',
    'a_b',
    'a.b',
    '',
  ];
  for (const label of labels) {
    if (isNameLabel(label)) assert.ok(midnames.isValidDomainName(label), label);
  }
  // The name SDK lowercases first; a label with a capital would register as another name.
  assert.ok(midnames.isValidDomainName('Alice') && !isNameLabel('Alice'));
  const { names } = setup();
  assert.equal(names.fullName('alice'), NAME);
  assert.throws(() => names.fullName('alice.evil'), InvalidNameError);
});
