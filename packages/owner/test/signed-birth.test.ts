import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { p256 } from '@noble/curves/nist.js';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  discardPendingPasskey,
  Kernel,
  loadRecord,
  openAuthority,
  openSignedBirth,
  openViewing,
  prepareSignedBirth,
  registerPasskey,
  saveRecord,
  type AccSignedBirthModule,
  type SignedBirthOptions,
} from '@midnight-ntwrk/mn-passport-owner';
import { deployTransaction } from '../dist/deploy/birth.js';
import { signedActivationArguments } from '../dist/deploy/activate.js';
import { openViewingKey, prfInputs } from '../dist/kernel/index.js';
import { memoryDeviceKeys, memoryStore, stubModule, verifierKey } from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, prf, prfPasskey, site } from './fake-webauthn.js';

const fill = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const genesis = fill(9);

const options = (over: Partial<SignedBirthOptions> = {}): SignedBirthOptions => ({
  ledger,
  kernel: new Kernel(),
  module: stubModule({ args: [], bootKey: undefined }),
  plan: { waveOne: ['activate_initial_passkey'], updates: [] },
  verifierKey,
  networkId: 'undeployed',
  network: { caip2Id: 'midnight:undeployed', genesisHash: genesis },
  allowUnregistered: true,
  site: { ...site, platform: fakePlatform(fakeAuthenticator().webauthn) },
  deviceKeys: memoryDeviceKeys(),
  randomBytes: (n) => new Uint8Array(randomBytes(n)),
  ...over,
});

test('a mode 1 birth seals the config network, and its boot commits to the key it records', async () => {
  const sent = { args: [] as unknown[], bootKey: undefined as unknown };
  const { record } = await prepareSignedBirth(options({ module: stubModule(sent) }));
  const network = genesis.map((b) => b + 1);
  assert.deepEqual([sent.args[0], ...sent.args.slice(5)], [fill(4), 1n, network]);
  assert.equal(record.network, Buffer.from(network).toString('hex'));
  const { x, y } = sent.bootKey as { x: bigint; y: bigint };
  const hex = (n: bigint) => n.toString(16).padStart(64, '0');
  assert.equal(record.temporary.publicKey, hex(x) + hex(y));
});

test('the sealed CAIP-2 ID comes from the network ID, and a config of another chain is refused before any key', async () => {
  const stub = stubModule({ args: [], bootKey: undefined });
  let sealed = '';
  const module = {
    ...stub,
    pureCircuits: {
      ...stub.pureCircuits,
      derive_bootstrap_network: (
        ...args: Parameters<typeof stub.pureCircuits.derive_bootstrap_network>
      ) => {
        sealed = Buffer.from(args[1].subarray(0, Number(args[0]))).toString('ascii');
        return stub.pureCircuits.derive_bootstrap_network(...args);
      },
    },
  };
  const preview = Buffer.from(
    '3c096de209e06a1a8c52be7bda109ee8c891a42288c0a9db5495f9616dd13796',
    'hex',
  );
  const previewBirth = { module, networkId: 'preview', allowUnregistered: false };
  await prepareSignedBirth(options({ ...previewBirth, network: { genesisHash: preview } }));
  assert.equal(sealed, 'midnight:preview');

  const deviceKeys = memoryDeviceKeys();
  for (const over of [
    { network: { caip2Id: 'midnight:preview', genesisHash: genesis } },
    { ...previewBirth, network: { genesisHash: genesis } },
    { allowUnregistered: false },
  ]) {
    await assert.rejects(prepareSignedBirth(options({ deviceKeys, ...over })), RangeError);
  }
  assert.equal(deviceKeys.keys.size, 0);
});

test('a site with no WebAuthn or with a bad origin is refused before the device key', async () => {
  const { webauthn } = fakeAuthenticator();
  const cases = [
    [{ platform: fakePlatform(undefined) }, 'no-webauthn'],
    [{ platform: fakePlatform(webauthn), originLength: site.originLength + 1 }, 'origin-rule'],
  ] as const;
  for (const [over, reason] of cases) {
    const deviceKeys = memoryDeviceKeys();
    await assert.rejects(prepareSignedBirth(options({ deviceKeys, site: { ...site, ...over } })), {
      name: 'PasskeyError',
      reason,
    });
    assert.equal(deviceKeys.keys.size, 0);
  }
});

test('a mode 1 birth with a plan whose wave 1 cannot activate it is refused before any key', async () => {
  const deviceKeys = memoryDeviceKeys();
  const plan = { waveOne: ['activate_initial_device_with_p256'], updates: [] };
  await assert.rejects(prepareSignedBirth(options({ deviceKeys, plan })), RangeError);
  assert.equal(deviceKeys.keys.size, 0);
});

async function register(over = {}) {
  const deviceKeys = memoryDeviceKeys();
  const sent = { args: [], bootKey: undefined, signatures: 0 };
  const module = stubModule(sent);
  const { record } = await prepareSignedBirth(options({ deviceKeys, module }));
  const name = record.deviceKey ?? assert.fail('no device key');
  const { authenticator, webauthn } = fakeAuthenticator();
  const store = memoryStore();
  // A run saves the record before its first send.
  await saveRecord(store, record);
  const registering = {
    record,
    circuits: module.pureCircuits,
    store,
    deviceKeys,
    site: {
      ...site,
      platform: fakePlatform(webauthn),
      rpName: 'Passport',
      user: { name: 'alice', displayName: 'Alice' },
      ...over,
    },
  };
  const run = registerPasskey(registering);
  return { record, name, deviceKeys, authenticator, store, run, registering, sent };
}

test('registration sends the address as user.id, and the device key goes once the PRF wraps are stored', async () => {
  const { record, name, deviceKeys, authenticator, store, run } = await register();
  const { record: next } = await run;
  assert.deepEqual(authenticator.lastUserId, new Uint8Array(Buffer.from(record.address, 'hex')));
  assert.equal(authenticator.prompts, 2, 'the create, then one sign-in that reads the PRF');
  assert.equal(next.deviceKey, undefined);
  assert.notEqual(next.authority.wrap, record.authority.wrap);
  assert.equal(deviceKeys.keys.has(name), false);
  assert.deepEqual(await loadRecord(store, record.address), JSON.parse(JSON.stringify(next)));
});

test('a fresh registration takes two prompts and stores an activation approval that a reload sends with no prompt', async () => {
  const { record, authenticator, store, run, registering, sent } = await register();
  await run;
  assert.equal(sent.signatures, 1);
  const reloaded = await loadRecord(store, record.address);
  assert.ok(reloaded?.version === 2 && reloaded.approval);
  // It checks the stored assertion against the activation challenge of the registered key.
  signedActivationArguments(reloaded, registering);
  assert.equal(authenticator.prompts, 2);
});

test('a registration that stops before the device key is deleted keeps its name for the next run', async () => {
  const { record, name, deviceKeys, store, run } = await register();
  deviceKeys.delete = () => Promise.reject(new Error('the page closed'));
  await assert.rejects(run, /closed/);
  const stored = await loadRecord(store, record.address);
  assert.ok(stored?.version === 2 && stored.passkey, 'the PRF wraps are stored');
  assert.equal(stored.staleDeviceKey, name);
  assert.equal(deviceKeys.keys.has(name), true);
});

test('after a reload the birth keys open from the device key, then from one PRF read once registered', async () => {
  const { record, name, deviceKeys, run } = await register();
  const circuits = stubModule({ args: [], bootKey: undefined }).pureCircuits;
  const same = (keys: Awaited<ReturnType<typeof openSignedBirth>>, r: typeof record) => {
    assert.equal(keys.authority.verifyingKey.value, r.authority.publicKey);
    const { x, y } = keys.temporary.publicKey;
    const hex = (n: bigint) => n.toString(16).padStart(64, '0');
    assert.equal(hex(x) + hex(y), r.temporary.publicKey);
  };
  same(await openSignedBirth({ ledger, circuits, record, deviceKeys }), record);

  const { record: registered } = await run;
  const passkey = prfPasskey();
  same(
    await openSignedBirth({ ledger, circuits, record: registered, deviceKeys, passkey }),
    record,
  );
  assert.equal(passkey.reads, 1);
  const active = { ...registered, temporary: { ...registered.temporary, wrap: undefined } };
  await assert.rejects(
    openSignedBirth({ ledger, circuits, record: active, deviceKeys, passkey }),
    RangeError,
  );
  assert.equal(passkey.reads, 1, 'an active account is refused before the prompt');
  await assert.rejects(openSignedBirth({ ledger, circuits, record, deviceKeys }), {
    code: 'DEVICE_KEY_LOST',
  });
  assert.equal(deviceKeys.keys.has(name), false);
});

test('a registered record opens each key with one PRF read and refuses a changed PRF, and an unregistered one asks for no PRF', async () => {
  const { record, run } = await register();
  const passkey = prfPasskey();
  await assert.rejects(openAuthority(ledger, passkey, record), RangeError);
  await assert.rejects(openViewing(new Kernel(), passkey, record), RangeError);
  assert.equal(passkey.reads, 0);
  const { record: registered } = await run;
  const authority = await openAuthority(ledger, passkey, registered);
  assert.equal(authority.verifyingKey.value, registered.authority.publicKey);
  await openViewing(new Kernel(), passkey, registered);
  assert.equal(passkey.reads, 2);
  const changed = {
    readPrf: async () => ({ first: fill(5), second: fill(5), userVerified: true }),
  };
  await assert.rejects(openAuthority(ledger, changed, registered), {
    code: 'AUTHORITY_KEY_MISMATCH',
  });
  await assert.rejects(openViewing(new Kernel(), changed, registered), {
    code: 'VIEWING_WRAP_MISMATCH',
  });
});

test('a registered record holds no PRF output or viewing secret, and a resend of its deploy keeps the address and the authority', async () => {
  const { run } = await register();
  const { record } = await run;
  const { first, second } = await prfInputs();
  const viewing = await openViewingKey(prf(second), {
    publicKey: Buffer.from(record.viewing.publicKey, 'hex'),
    wrap: Buffer.from(record.viewing.wrap, 'hex'),
  });
  assert.ok(viewing);
  const text = JSON.stringify(record);
  for (const output of [prf(first), prf(second), viewing]) {
    assert.ok(!text.includes(Buffer.from(output).toString('hex')));
  }
  const tx = ledger.Transaction.deserialize(
    'signature',
    'pre-proof',
    'pre-binding',
    deployTransaction(ledger, record, 120_000),
  );
  const deploy = [...(tx.intents?.values() ?? [])].flatMap((i) => i.actions)[0];
  assert.ok(deploy instanceof ledger.ContractDeploy);
  assert.equal(deploy.address, record.address);
  assert.deepEqual(
    deploy.initialState.maintenanceAuthority.committee.map((key) => key.value),
    [record.authority.publicKey],
  );
});

/** A registration whose page closes after the create: the record with the passkey is never stored. */
async function stoppedBeforeSave() {
  const registration = await register();
  const { store, run } = registration;
  const set = store.set;
  store.set = (key, value) =>
    Buffer.from(value).includes('"passkey"')
      ? Promise.reject(new Error('closed'))
      : set(key, value);
  await assert.rejects(run, /closed/);
  store.set = set;
  const resume = async () => {
    const stopped = await loadRecord(store, registration.record.address);
    assert.ok(stopped?.version === 2 && stopped.passkey === undefined);
    return registerPasskey({ ...registration.registering, record: stopped });
  };
  return { ...registration, resume };
}

test('a registration stopped before its save finds the passkey by its user handle, with no second create', async () => {
  const { name, deviceKeys, authenticator, resume } = await stoppedBeforeSave();
  const userId = authenticator.lastUserId;
  authenticator.lastUserId = new Uint8Array(32);
  await assert.rejects(resume(), { code: 'PASSKEY_REFUSED', reason: 'user-handle' });
  authenticator.lastUserId = userId;
  const { record, passkey } = await resume();
  assert.equal(authenticator.creates, 1);
  assert.deepEqual(passkey.publicKey, p256.getPublicKey(authenticator.secretKey, false).slice(1));
  assert.equal(record.passkey?.credentialId, '01'.repeat(16));
  assert.equal(record.approval, undefined, 'its sign-in did not sign the activation challenge');
  assert.equal(deviceKeys.keys.has(name), false);
});

test('a stopped registration whose key cannot be recovered zeros the PRF outputs it read', async () => {
  const { authenticator, registering, store, record } = await stoppedBeforeSave();
  const webauthn = registering.site.platform.webauthn ?? assert.fail('no WebAuthn');
  const outputs: Uint8Array[] = [];
  const get: typeof webauthn.get = async (options) => {
    const got = await webauthn.get(options);
    // Another key signs the second assertion, so the two give no common key.
    authenticator.signingKey = new Uint8Array(32).fill(7);
    outputs.push(...[got.prf?.first, got.prf?.second].filter((o) => o !== undefined));
    return got;
  };
  const stopped = await loadRecord(store, record.address);
  assert.ok(stopped?.version === 2);
  const platform = { ...registering.site.platform, webauthn: { ...webauthn, get } };
  await assert.rejects(
    registerPasskey({ ...registering, record: stopped, site: { ...registering.site, platform } }),
    { code: 'PASSKEY_REFUSED', reason: 'public-key' },
  );
  assert.equal(outputs.length, 2);
  for (const output of outputs) assert.deepEqual(output, new Uint8Array(32));
});

test('a stopped registration whose sign-in has a malformed signature zeros the PRF outputs it read', async () => {
  const { registering, store, record } = await stoppedBeforeSave();
  const webauthn = registering.site.platform.webauthn ?? assert.fail('no WebAuthn');
  const outputs: Uint8Array[] = [];
  const get: typeof webauthn.get = async (options) => {
    const got = await webauthn.get(options);
    if (got.prf === undefined) return got;
    outputs.push(...[got.prf.first, got.prf.second].filter((o) => o !== undefined));
    return { ...got, signature: Uint8Array.of(0x30) };
  };
  const stopped = await loadRecord(store, record.address);
  assert.ok(stopped?.version === 2);
  const platform = { ...registering.site.platform, webauthn: { ...webauthn, get } };
  await assert.rejects(
    registerPasskey({ ...registering, record: stopped, site: { ...registering.site, platform } }),
    { code: 'ASSERTION_PROFILE', reason: 'signature' },
  );
  assert.equal(outputs.length, 2);
  for (const output of outputs) assert.deepEqual(output, new Uint8Array(32));
});

test('a dismissed sign-in keeps the mark, and only a discard lets the next registration create', async () => {
  const { authenticator, store, record, resume } = await stoppedBeforeSave();
  authenticator.dismiss = (options) => options.allowCredentialIds === undefined;
  await assert.rejects(resume(), { code: 'CANCELLED' });
  await assert.rejects(resume(), { code: 'CANCELLED' });
  assert.equal(authenticator.creates, 1);
  const stopped = await loadRecord(store, record.address);
  assert.ok(stopped?.version === 2);
  await discardPendingPasskey(store, stopped);
  await resume();
  assert.equal(authenticator.creates, 2);
});

test('a discard from a stale copy keeps the passkey that another run saved', async () => {
  const { store, record, run } = await register();
  const { record: registered } = await run;
  await assert.rejects(discardPendingPasskey(store, record), RangeError);
  assert.deepEqual(await loadRecord(store, record.address), JSON.parse(JSON.stringify(registered)));
});

test('a passkey whose assertion is outside the profile is refused before its record is saved', async () => {
  const { record, name, deviceKeys, authenticator, store, run, sent } = await register();
  authenticator.getClientData = (json) => Uint8Array.of(...json, 0x20);
  await assert.rejects(run, { code: 'ASSERTION_PROFILE', reason: 'client-data' });
  assert.equal((await loadRecord(store, record.address))?.passkey, undefined);
  assert.equal(sent.signatures, 0, 'the temporary key signs no refused passkey');
  assert.equal(deviceKeys.keys.has(name), true, 'the secrets stay under the device key');
});

test('a found passkey whose sign-in is outside the profile loses its mark, so the next registration creates', async () => {
  const { authenticator, store, record, resume } = await stoppedBeforeSave();
  authenticator.getClientData = (json) => Uint8Array.of(...json, 0x20);
  await assert.rejects(resume(), { code: 'ASSERTION_PROFILE', reason: 'client-data' });
  const stored = await loadRecord(store, record.address);
  assert.ok(stored?.version === 2 && stored.registering === undefined);
  delete authenticator.getClientData;
  await resume();
  assert.equal(authenticator.creates, 2);
});

const compact = (der: Uint8Array): string =>
  Buffer.from(p256.Signature.fromBytes(der, 'der').toBytes('compact')).toString('hex');

test('a security key that signs its PRF output signs the activation in one more prompt with no PRF', async () => {
  const { record, authenticator, store, run, sent } = await register();
  authenticator.securityKey = true;
  await run;
  assert.equal(authenticator.prompts, 3);
  const [withPrf, signed] = authenticator.gets;
  assert.ok(withPrf?.options.prf && signed && authenticator.gets.length === 2);
  assert.equal(signed.options.prf, undefined);
  assert.deepEqual(signed.options.challenge, withPrf.options.challenge);
  const stored = await loadRecord(store, record.address);
  assert.ok(stored?.version === 2 && stored.approval && stored.passkey);
  const { assertion } = stored.approval;
  assert.equal(assertion.signature, compact(signed.signature));
  assert.equal(assertion.authenticatorData.length, 74, 'the 37 bytes of the contract profile');
  assert.equal(sent.signatures, 1);
});

test('a found security key also gets the PRF and the signature from two prompts', async () => {
  const { authenticator, resume } = await stoppedBeforeSave();
  authenticator.securityKey = true;
  const before = authenticator.prompts;
  const { passkey } = await resume();
  assert.equal(authenticator.prompts - before, 3, 'the search, the PRF, then the signature');
  assert.deepEqual(passkey.publicKey, p256.getPublicKey(authenticator.secretKey, false).slice(1));
});

test('a key with no user verification is refused as needing a PIN before a second prompt or an approval', async () => {
  const { record, authenticator, store, run, sent } = await register();
  authenticator.securityKey = true;
  authenticator.flags = 1;
  await assert.rejects(run, {
    code: 'PASSKEY_REFUSED',
    reason: 'user-verification',
    message: /PIN/,
  });
  assert.equal(authenticator.prompts, 2);
  assert.equal(sent.signatures, 0);
  assert.deepEqual(authenticator.gets[0]?.prf?.first, new Uint8Array(32));
  const stored = await loadRecord(store, record.address);
  assert.ok(stored?.version === 2 && stored.registering === undefined && !stored.passkey);
});

test('a site whose policy is not the one of the boot is refused before any prompt', async () => {
  const { authenticator, run } = await register({ rpId: 'other.test' });
  await assert.rejects(run, { code: 'PASSKEY_REFUSED', reason: 'origin' });
  assert.equal(authenticator.prompts, 0);
});

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

test(
  'with the compiled module, the deploy holds only wave 1, mode 1, the record network, and the record boot',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const artifact = await openAccArtifact(
      async (path) =>
        new Uint8Array(await readFile(path === MANIFEST_FILE ? MANIFEST : join(dir ?? '', path))),
    );
    // Beside this test, so that it resolves compact-runtime from the workspace.
    const copy = new URL('acc-module.js', import.meta.url);
    await writeFile(copy, await artifact.read('contract/index.js'));
    const compiled = (await import(copy.href)) as {
      Contract: new (witnesses: object) => AccSignedBirthModule['contract'];
      pureCircuits: AccSignedBirthModule['pureCircuits'];
      ledger(data: unknown): {
        boot: Uint8Array;
        bootstrap_mode: bigint;
        bootstrap_network: Uint8Array;
      };
    };
    const { record } = await prepareSignedBirth(
      options({
        module: {
          contract: new compiled.Contract({ held_coin: () => assert.fail('no coin read') }),
          pureCircuits: compiled.pureCircuits,
        },
        plan: { waveOne: ['deposit_unshielded', 'activate_initial_passkey'], updates: [] },
        verifierKey: (circuit) => artifact.read(`keys/${circuit}.verifier`),
      }),
    );
    const tx = ledger.Transaction.deserialize(
      'signature',
      'pre-proof',
      'pre-binding',
      Buffer.from(record.deploy, 'hex'),
    );
    const deploy = [...(tx.intents?.values() ?? [])].flatMap((i) => i.actions)[0];
    assert.ok(deploy instanceof ledger.ContractDeploy);
    // The constructor's state lists every circuit with no key; none of those may ship.
    assert.deepEqual(deploy.initialState.operations().map(String).sort(), [
      'activate_initial_passkey',
      'deposit_unshielded',
    ]);
    // The module reads state through compact-runtime, a different WASM instance from the ledger's.
    const runtime = await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');
    const state = compiled.ledger(
      runtime.ContractState.deserialize(deploy.initialState.serialize()).data,
    );
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    assert.deepEqual(
      [state.bootstrap_mode, hex(state.bootstrap_network), hex(state.boot)],
      [1n, record.network, record.boot],
    );
  },
);
