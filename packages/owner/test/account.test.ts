import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { p256 } from '@noble/curves/nist.js';
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  armsOf,
  MANIFEST_FILE,
  openAccArtifact,
  UnknownBindingError,
  type AccManifest,
  type Identified,
} from '@midnight-ntwrk/mn-passport-contract';
import {
  IndexerUnreachableError,
  type Indexer,
  type LocalStore,
} from '@midnight-ntwrk/mn-passport-core';
import {
  assertNoAccount,
  lookupAccount,
  runBirth,
  saveRecord,
  type AccLookupModule,
  type AccountLedger,
  type SignedBirthRecord,
} from '@midnight-ntwrk/mn-passport-owner';
import { lookupWith } from '../dist/account.js';
import { findAccountWith } from '../dist/find-account.js';
import { contractPoint } from '@midnight-ntwrk/mn-passport-core';
import { AuthorityKey } from '../dist/kernel/index.js';
import {
  ACTIVATION,
  FakeChain,
  fakeEntry,
  fakePureCircuits,
  memoryStore,
  testRecord,
  testUnregisteredRecord,
  verifierKey,
} from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, site } from './fake-webauthn.js';

const PIN_BYTES = new Uint8Array(
  await readFile(new URL('../../contract/generated/passport-manifest.json', import.meta.url)),
);
const readPin = async (path: string): Promise<Uint8Array> => {
  assert.equal(path, MANIFEST_FILE);
  return PIN_BYTES;
};
const pin = await openAccArtifact(readPin);

const KEY_SHA = createHash('sha256')
  .update(await verifierKey())
  .digest('hex');
const keyFile = { size: 0, sha256: KEY_SHA };
const manifest: AccManifest = {
  ...pin.manifest,
  circuits: {
    shared: ['deposit_a', 'recover_a'],
    // As in the pin: the activation of each mode is in the p256 arm.
    p256: ['activate_initial_device_with_p256', 'activate_initial_passkey', 'add_device_with_p256'],
    jubjub: [],
    k256: [],
  },
  waveOne: { p256: ['deposit_a', 'activate_initial_device_with_p256'], jubjub: [], k256: [] },
  files: new Map(
    [
      'deposit_a',
      'recover_a',
      'activate_initial_device_with_p256',
      'activate_initial_passkey',
      'add_device_with_p256',
    ].map((c) => [`keys/${c}.verifier`, keyFile]),
  ),
};

// One build: the test manifest. The registry's own tests cover a table of several builds.
const identify = async (onChain: ReadonlyMap<string, string>): Promise<Identified> => ({
  artifact: { ...pin, manifest },
  status: 'current',
  ...armsOf(manifest, onChain),
});

// The legacy activation stays missing: no birth deploys it.
const ALL = ['deposit_a', 'recover_a', 'activate_initial_passkey', 'add_device_with_p256'];

function moduleFor(view: {
  booted: boolean;
  nonce: bigint;
  entries: Set<string>;
  epoch?: bigint;
}): AccLookupModule {
  return {
    ledger: (): AccountLedger => ({
      booted: view.booted,
      device_epoch: view.epoch ?? 0n,
      auth_nonce: view.nonce,
      devices: { member: (entry) => view.entries.has(Buffer.from(entry).toString('hex')) },
    }),
    pureCircuits: fakePureCircuits,
  };
}

async function onChain(circuits: readonly string[]): Promise<ledger.ContractState> {
  const state = new ledger.ContractState();
  for (const circuit of circuits) {
    const op = new ledger.ContractOperation();
    op.verifierKey = await verifierKey();
    state.setOperation(circuit, op);
  }
  return state;
}

type View = Parameters<typeof moduleFor>[0];
const lookup = (
  store: LocalStore,
  view: View,
  indexer: Indexer = new FakeChain().indexer,
): ReturnType<typeof lookupWith> =>
  lookupWith({ store, indexer, module: moduleFor(view) }, identify);
const NO_VIEW: View = { booted: false, nonce: 0n, entries: new Set() };
const newRecord = () => testRecord(ledger.signatureVerifyingKey(ledger.sampleSigningKey()));

async function setup(): Promise<{
  chain: FakeChain;
  lookup: (view: View, indexer?: Indexer) => ReturnType<typeof lookupWith>;
  store: LocalStore;
  record: SignedBirthRecord;
  address: string;
  pk: ReturnType<typeof contractPoint>;
}> {
  const chain = new FakeChain();
  const store = memoryStore();
  // A run drops the temporary wrap once the activation is final.
  const fresh = newRecord();
  const record = { ...fresh, temporary: { ...fresh.temporary, wrap: undefined } };
  await saveRecord(store, record);
  return {
    chain,
    store,
    record,
    address: record.address,
    pk: contractPoint(Buffer.from(record.passkey?.publicKey ?? '', 'hex')),
    lookup: (view, indexer = chain.indexer) => lookup(store, view, indexer),
  };
}

test('a saved record claims the account, so after a reload it resumes and a second birth is refused', async () => {
  const entries = new Map<string, Uint8Array>();
  const store = memoryStore(entries);
  assert.deepEqual(await lookup(store, NO_VIEW), { state: 'none' });
  await assertNoAccount(store);
  const record = newRecord();
  await saveRecord(store, record);
  await saveRecord(store, record);

  const reloaded = memoryStore(entries);
  await assert.rejects(assertNoAccount(reloaded), { code: 'ACCOUNT_EXISTS' });
  await assert.rejects(saveRecord(reloaded, newRecord()), { code: 'ACCOUNT_EXISTS' });
  const found = await lookup(reloaded, NO_VIEW);
  assert.equal(found.state === 'deploying' && found.record.address, record.address);
});

test('a failed record save leaves no claim, so it blocks no new birth', async () => {
  const store = memoryStore();
  const full: LocalStore = {
    ...store,
    set: (key, value) =>
      key.startsWith('deploy:')
        ? Promise.reject(new Error('the disk is full'))
        : store.set(key, value),
  };
  await assert.rejects(saveRecord(full, newRecord()), /the disk is full/);
  await assertNoAccount(store);
  const next = newRecord();
  await saveRecord(store, next);
  const found = await lookup(store, NO_VIEW);
  assert.equal(found.state === 'deploying' && found.record.address, next.address);
});

test('a birth that stops before its first payment still blocks a second birth', async () => {
  const chain = new FakeChain();
  const store = memoryStore();
  const { key: authority } = await AuthorityKey.create(ledger, new Uint8Array(32).fill(9));
  await assert.rejects(
    runBirth(testRecord(authority.verifyingKey), {
      ...runOptions(chain, store, authority),
      prover: { prove: () => Promise.reject(new Error('the prover is down')) },
    }),
    /the prover is down/,
  );
  await assert.rejects(assertNoAccount(store), { code: 'ACCOUNT_EXISTS' });
});

test('an account that is not on chain, not active, or not complete is still deploying', async () => {
  const { chain, lookup } = await setup();
  const view = { booted: true, nonce: 0n, entries: new Set<string>() };
  assert.equal((await lookup(view)).state, 'deploying');
  chain.state = await onChain(['deposit_a', 'activate_initial_passkey']);
  assert.equal((await lookup(view)).state, 'deploying');
  chain.state = await onChain(ALL);
  assert.equal((await lookup({ ...view, booted: false })).state, 'deploying');
});

test('a complete account is ready with the live use counter of this passkey, once its temporary key is dropped', async () => {
  const { chain, lookup, store, record, address, pk } = await setup();
  chain.state = await onChain(ALL);
  const view = {
    booted: true,
    nonce: 3n,
    epoch: 1n,
    entries: new Set([fakeEntry(address, pk, 1n, 2n)]),
  };
  const found = await lookup(view);
  assert.equal(found.state, 'ready');
  assert.equal(found.state === 'ready' && found.useCounter, 2n);
  await assert.rejects(lookup({ booted: true, nonce: 3n, entries: new Set() }), {
    code: 'ACCOUNT_MISMATCH',
  });
  await saveRecord(store, { ...record, temporary: { ...record.temporary, wrap: '00' } });
  const held = await lookup(view);
  assert.equal(held.state === 'deploying' && held.step, 'update');
});

test('an account that lacks a planned grant-spend or k256 update is still deploying, and one whose plan has no such update is ready', async () => {
  const { chain, store, record, address, pk } = await setup();
  const grant = 'withdraw_unshielded_with_grant_jubjub';
  const arm = 'add_device_with_k256';
  const withSet: AccManifest = {
    ...manifest,
    circuits: {
      ...manifest.circuits,
      jubjub: ['activate_initial_device_with_jubjub', grant],
      k256: [arm],
    },
    files: new Map([
      ...manifest.files,
      [`keys/${grant}.verifier`, keyFile],
      [`keys/${arm}.verifier`, keyFile],
    ]),
  };
  const view = {
    booted: true,
    nonce: 3n,
    epoch: 1n,
    entries: new Set([fakeEntry(address, pk, 1n, 2n)]),
  };
  const state = async (): Promise<string> => {
    const found = await lookupWith(
      { store, indexer: chain.indexer, module: moduleFor(view) },
      async (deployed) => ({
        artifact: { ...pin, manifest: withSet },
        status: 'current',
        ...armsOf(withSet, deployed),
      }),
    );
    return found.state === 'deploying' ? found.step : found.state;
  };
  await saveRecord(store, {
    ...record,
    plan: { ...record.plan, updates: [...record.plan.updates, [grant]] },
  });
  chain.state = await onChain(ALL);
  assert.equal(await state(), 'update');
  chain.state = await onChain([...ALL, grant]);
  assert.equal(await state(), 'ready');
  // A run follows the stored plan, so a set that the plan does not name must not hold the account.
  await saveRecord(store, record);
  chain.state = await onChain(ALL);
  assert.equal(await state(), 'ready');
  // The tab closed after the k256 plan was saved and before the run sent it.
  await saveRecord(store, {
    ...record,
    plan: { ...record.plan, updates: [...record.plan.updates, [arm]] },
  });
  assert.equal(await state(), 'update');
});

test('an account shows each step from the record and the chain, then is ready at its passkey entry once the temporary key is dropped', async () => {
  const chain = new FakeChain();
  const store = memoryStore();
  const record = testUnregisteredRecord(newRecord());
  await saveRecord(store, record);
  const step = async (view: View): Promise<string> => {
    const found = await lookup(store, view, chain.indexer);
    return found.state === 'deploying' ? found.step : found.state;
  };
  const passkey = { credentialId: '07', publicKey: '00'.repeat(64) };
  const entry = fakeEntry(record.address, contractPoint(new Uint8Array(64)), 0n, 1n);
  const booted = { booted: true, nonce: 1n, entries: new Set([entry]) };
  assert.equal(await step(NO_VIEW), 'deploy');
  chain.state = await onChain(['deposit_a', 'activate_initial_passkey']);
  assert.equal(await step(NO_VIEW), 'register');
  const registered = { ...record, deviceKey: undefined, passkey };
  await saveRecord(store, registered);
  assert.equal(await step(NO_VIEW), 'activate');
  assert.equal(await step(booted), 'update');
  chain.state = await onChain([
    'deposit_a',
    'recover_a',
    'activate_initial_passkey',
    'add_device_with_p256',
  ]);
  // A run that stopped before the activation was final kept the wrap. Only a run drops it.
  assert.equal(await step(booted), 'update');
  const temporary = { ...record.temporary, wrap: undefined };
  await saveRecord(store, { ...registered, temporary });
  const found = await lookup(store, booted, chain.indexer);
  assert.equal(found.state === 'ready' && found.useCounter, 1n);
});

test('an account of an unknown build, or an unreachable indexer, is an error, never "none"', async () => {
  const { chain, store } = await setup();
  chain.state = await onChain(['deposit_a', 'activate_initial_passkey']);
  const options = {
    store,
    indexer: chain.indexer,
    module: moduleFor(NO_VIEW),
    readFor: () => readPin,
  };
  await assert.rejects(lookupAccount(options), UnknownBindingError);
  const down: Indexer = {
    ...chain.indexer,
    contractState: () => Promise.reject(new IndexerUnreachableError('network')),
  };
  await assert.rejects(lookupAccount({ ...options, indexer: down }), IndexerUnreachableError);
});

test('an account of the pinned build with no p256 circuit holds no passkey device', async () => {
  const { chain, store } = await setup();
  chain.state = await onChain(['deposit_unshielded']);
  await assert.rejects(
    lookupAccount({
      store,
      indexer: chain.indexer,
      module: moduleFor(NO_VIEW),
      readFor: () => readPin,
    }),
    { code: 'ACCOUNT_MISMATCH' },
  );
});

function runOptions(
  chain: FakeChain,
  store: LocalStore,
  authority: AuthorityKey,
): Parameters<typeof runBirth>[1] {
  return {
    ledger,
    store,
    sender: chain.sender,
    prover: chain.prover,
    indexer: chain.indexer,
    authority,
    booted: () => false,
    activate: async () => ACTIVATION,
    verifierKey,
    timeoutMs: 1_000,
    sleep: async () => {},
  };
}

test('a birth run on a device that holds another account sends nothing', async () => {
  const chain = new FakeChain();
  const store = memoryStore();
  await saveRecord(store, newRecord());
  const { key: authority } = await AuthorityKey.create(ledger, new Uint8Array(32).fill(9));
  await assert.rejects(
    runBirth(testRecord(authority.verifyingKey), runOptions(chain, store, authority)),
    {
      code: 'ACCOUNT_EXISTS',
    },
  );
  assert.deepEqual(chain.sent, []);
});

// A wiped device: an empty store, and the passkey on the authenticator, as a sync gives it.
function newDevice(view: View) {
  const chain = new FakeChain();
  const { authenticator, webauthn } = fakeAuthenticator(new Uint8Array(32).fill(6));
  const address = 'ab'.repeat(32);
  authenticator.lastUserId = Buffer.from(address, 'hex');
  const publicKey = p256.getPublicKey(authenticator.secretKey, false).slice(1);
  const own = { ...view, entries: new Set([...view.entries]) };
  const find = (indexer: Indexer = chain.indexer) =>
    findAccountWith(
      { site: { ...site, platform: fakePlatform(webauthn) }, indexer, module: moduleFor(own) },
      identify,
    );
  return { chain, authenticator, address, publicKey, own, find };
}

test('a wiped device finds its account with one prompt, at the passkey key that the chain lists', async () => {
  const { chain, authenticator, address, publicKey, own, find } = newDevice({
    booted: true,
    nonce: 4n,
    entries: new Set(),
  });
  own.entries.add(fakeEntry(address, contractPoint(publicKey), 0n, 3n));
  chain.state = await onChain(ALL);
  // One signature fits two keys, in a random order. Each run must pick the signer's.
  for (let run = 1; run <= 16; run++) {
    const found = await find();
    assert.equal(found.state, 'found');
    assert.equal(found.state === 'found' && found.address, address);
    assert.deepEqual(found.state === 'found' && found.passkey.publicKey, publicKey);
    assert.equal(found.state === 'found' && found.useCounter, 3n);
    assert.equal(authenticator.prompts, run);
  }
});

test('a passkey that names no account, or is not yet a device of it, is never found', async () => {
  const { chain, authenticator, address, publicKey, own, find } = newDevice(NO_VIEW);
  assert.deepEqual(await find(), { state: 'no-account', reason: 'no-contract' });
  chain.state = await onChain(ALL);
  assert.deepEqual(await find(), { state: 'not-a-device', address, reason: 'not-active' });
  own.booted = true;
  own.nonce = 1n;
  // Another key's entry: the first device's passkey, not this one.
  own.entries.add(fakeEntry(address, contractPoint(new Uint8Array(64).fill(1)), 0n, 1n));
  assert.deepEqual(await find(), { state: 'not-a-device', address, reason: 'not-listed' });
  own.entries.add(fakeEntry(address, contractPoint(publicKey), 0n, 0n));
  assert.equal((await find()).state, 'found');
  // A mode 0 passkey holds a random user id of 16 bytes, or none.
  for (const userId of [new Uint8Array(16).fill(1), undefined]) {
    authenticator.lastUserId = userId;
    assert.deepEqual(await find(), { state: 'no-account', reason: 'user-handle' });
  }
});

test('a dismissed sign-in, a sign-in outside the profile, or an unreachable indexer never reads as no account', async () => {
  const { chain, authenticator, find } = newDevice(NO_VIEW);
  chain.state = await onChain(ALL);
  const unread: Indexer = {
    ...chain.indexer,
    contractState: () => Promise.reject(new Error('read before the check')),
  };
  authenticator.dismiss = () => true;
  assert.deepEqual(await find(unread), { state: 'no-passkey' });
  authenticator.dismiss = undefined;
  // User present, not verified: the contract refuses it.
  authenticator.flags = 1;
  await assert.rejects(find(unread), { code: 'ASSERTION_PROFILE', reason: 'flags' });
  authenticator.flags = 5;
  const down: Indexer = {
    ...chain.indexer,
    contractState: () => Promise.reject(new IndexerUnreachableError('network')),
  };
  await assert.rejects(find(down), IndexerUnreachableError);
});
