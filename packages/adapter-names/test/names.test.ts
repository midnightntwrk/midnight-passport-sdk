import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as midnames from '@midnames/sdk';
import { CostModel, Intent, Transaction } from '@midnightntwrk/ledger-v9';
import { LedgerTransaction } from '@midnightntwrk/midnight-js-types';
import {
  CancelledError,
  InvalidNameError,
  NameClosedError,
  NameNotRegisteredError,
  NameRefusedError,
  NameTakenError,
  NameWriteFailedError,
  NamesUnreachableError,
  TimeoutError,
  UpstreamError,
  isNameLabel,
  type NameStep,
  type PaidTransaction,
  type ProvenTransaction,
  type UnprovenTransaction,
} from '@midnight-ntwrk/mn-passport-core';
import { createNamesWith, type NamesWriteOptions } from '../dist/names.js';
import {
  ACCOUNT,
  OPTIONS,
  OTHER,
  PAYOUT,
  SPONSOR,
  accountName,
  fakeSdk,
  type FakeSdk,
} from './fake-sdk.js';

const NAME = 'alice.passport.night';

const unused = () => assert.fail('the seam was called');
const WRITE: NamesWriteOptions = {
  prover: { prove: unused },
  fees: { pay: unused },
  broadcast: { submit: unused },
  read: unused,
  sponsorAddress: SPONSOR,
  payout: PAYOUT,
};

function setup(write: NamesWriteOptions = WRITE, readTimeoutMs?: number) {
  const fake = fakeSdk();
  const names = createNamesWith(async () => fake.sdk, {
    ...OPTIONS,
    write,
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
  const { fake, names } = setup(WRITE, 20);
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

test('register makes the account the owner, paid by the sponsor, and reports each step', async () => {
  const { fake, names } = setup();
  const steps: NameStep[] = [];
  const done = await names.register('alice', ACCOUNT, { onProgress: (s) => steps.push(s) });
  assert.deepEqual(steps, ['quoting', 'registering', 'done']);
  assert.equal(done.fullName, NAME);
  assert.ok(done.transactionId);
  const [call] = fake.registers;
  assert.ok(call);
  const [name, params, , options] = call;
  assert.equal(name, NAME);
  assert.deepEqual(params, { owner: { kind: 'contract', address: ACCOUNT }, payout: PAYOUT });
  assert.equal(options.walletAddress, SPONSOR);
  assert.equal(options.signer, undefined);
  assert.equal(options.rootResolver, OPTIONS.rootResolver);
});

test('a name that the account owns already is done, and one that another owns is taken', async () => {
  const { fake, names } = setup();
  fake.names.set(NAME, accountName());
  assert.deepEqual(await names.register('alice', ACCOUNT), {
    fullName: NAME,
    transactionId: undefined,
  });
  fake.names.set(NAME, accountName(OTHER));
  await assert.rejects(names.register('alice', ACCOUNT), NameTakenError);
  assert.equal(fake.registers.length, 0);
});

test('a name that the account owns but that points elsewhere is taken', async () => {
  const { fake, names } = setup();
  fake.names.set(NAME, { ...accountName(), target: { type: 'contract', address: OTHER } });
  await assert.rejects(names.register('alice', ACCOUNT), NameTakenError);
  assert.equal(fake.registers.length, 0);
});

test('a name taken after the quote is taken, and one that our earlier try landed is done', async () => {
  const { fake, names } = setup();
  const race = (winner: string) => async () => {
    fake.names.set(NAME, accountName(winner));
    return midnames.failure(new midnames.DomainAlreadyRegisteredError(NAME));
  };
  fake.register = race(OTHER);
  await assert.rejects(names.register('alice', ACCOUNT), NameTakenError);
  fake.names.clear();
  fake.register = race(ACCOUNT);
  assert.equal((await names.register('alice', ACCOUNT)).transactionId, undefined);
});

test('a parent that is closed or not free refuses before any transaction', async () => {
  const { fake, names } = setup();
  fake.quote = { free: false, purchasable: false };
  await assert.rejects(
    names.register('alice', ACCOUNT),
    (e) => e instanceof NameClosedError && e.reason === 'closed',
  );
  fake.quote = { free: false, purchasable: true };
  await assert.rejects(
    names.register('alice', ACCOUNT),
    (e) => e instanceof NameClosedError && e.reason === 'not-free',
  );
  assert.equal(fake.registers.length, 0);
});

test('a registration that paid a price is refused', async () => {
  const { fake, names } = setup();
  fake.register = async (name) => {
    fake.names.set(name, accountName());
    return midnames.success({
      transactionId: '00'.repeat(33),
      paid: { coinColor: new Uint8Array(32), amount: 1n },
    });
  };
  await assert.rejects(
    names.register('alice', ACCOUNT),
    (e) => e instanceof NameClosedError && e.reason === 'not-free',
  );
});

test('a submit with a lost outcome waits for the name, so a retry does not pay twice', async () => {
  const unbound = await Transaction.fromParts(
    'undeployed',
    undefined,
    undefined,
    Intent.new(new Date(Date.now() + 60_000)),
  ).prove(
    { check: unused, prove: unused, lookupKey: async () => undefined },
    CostModel.initialCostModel(),
  );
  const paid: PaidTransaction = {
    stage: 'paid',
    bytes: unbound.bind().serialize(),
    id: '12'.repeat(32),
    submitBy: undefined,
  };
  const timeouts: number[] = [];
  const { fake, names } = setup({
    ...WRITE,
    ttlSeconds: 0.1,
    fees: { pay: async () => paid },
    broadcast: {
      submit: async (_tx, options) => {
        timeouts.push(options.timeoutMs);
        setTimeout(() => fake.names.set(NAME, accountName()), 30);
        throw new TimeoutError(options.timeoutMs);
      },
    },
  });
  fake.register = async (_name, _params, providers) => {
    try {
      const balanced = await providers.walletProvider.balanceTx(
        LedgerTransaction.seal('v9', 'Unbound', unbound),
      );
      return midnames.success({
        transactionId: await providers.midnightProvider.submitTx(balanced),
        paid: null,
      });
    } catch (error) {
      return midnames.failure(
        new midnames.NetworkError(`Failed to register domain: ${String(error)}`),
      );
    }
  };
  const done = await names.register('alice', ACCOUNT);
  assert.equal(done.transactionId, paid.id);
  assert.equal(fake.registers.length, 1);
  assert.deepEqual(timeouts, [100]);
});

test('a failed write is a write failure, never "unreachable"', async () => {
  const { fake, names } = setup();
  // The node reports a contract refusal this way.
  fake.register = async () => midnames.failure(new midnames.NetworkError('Custom error: 139'));
  await assert.rejects(
    names.register('alice', ACCOUNT),
    (e) => e instanceof NameWriteFailedError && e.transactionId === undefined,
  );
  fake.register = async () =>
    midnames.failure(
      new midnames.TransactionFailedError('register domain', 'FailEntirely', '0a0b'),
    );
  await assert.rejects(
    names.register('alice', ACCOUNT),
    (e) => e instanceof NameWriteFailedError && e.transactionId === '0a0b',
  );
});

test('a seam error inside the name SDK reaches the caller unchanged', async () => {
  const refusal = new CancelledError('user');
  const proved: UnprovenTransaction[] = [];
  const { fake, names } = setup({
    ...WRITE,
    prover: {
      prove: async (tx): Promise<ProvenTransaction> => {
        proved.push(tx);
        throw refusal;
      },
    },
  });
  const unproven = Transaction.fromParts(
    'undeployed',
    undefined,
    undefined,
    Intent.new(new Date(Date.now() + 60_000)),
  );
  fake.register = async (_name, _params, providers) => {
    try {
      await providers.proofProvider.proveTx(LedgerTransaction.seal('v9', 'Unproven', unproven));
      return midnames.success({ transactionId: '', paid: null });
    } catch (error) {
      // As the name SDK does: the cause's text, under its own code.
      return midnames.failure(
        new midnames.NetworkError(`Failed to register domain: ${String(error)}`),
      );
    }
  };
  await assert.rejects(names.register('alice', ACCOUNT), (e) => e === refusal);
  assert.deepEqual(proved[0]?.bytes, unproven.serialize());
});
