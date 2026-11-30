import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  Kernel,
  loadRecord,
  openSignedBirth,
  prepareSignedBirth,
  registerPasskey,
  type AccSignedBirthModule,
  type SignedBirthOptions,
} from '@midnight-ntwrk/mn-passport-owner';
import { memoryDeviceKeys, memoryStore, verifierKey } from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, prf, site } from './fake-webauthn.js';

const fill = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const genesis = fill(9);

function stubModule(sent: { args: unknown[]; bootKey: unknown }): AccSignedBirthModule {
  return {
    contract: {
      initialState: async (...args) => {
        sent.args = args.slice(1);
        return {
          currentContractState: { serialize: () => new ledger.ContractState().serialize() },
        };
      },
    },
    pureCircuits: {
      derive_bootstrap_network: (_length, _id, genesisHash, height, anchor) => {
        assert.deepEqual([height, anchor], [0n, genesisHash], 'the default anchor is genesis');
        return genesisHash.map((b) => b + 1);
      },
      derive_signed_boot_commitment: (_network, temporaryPk) => {
        sent.bootKey = temporaryPk;
        return fill(4);
      },
      challenge_signed_boot_jubjub: () => fill(0),
      compute_public_point_with_jubjub: (scalar) => ({ x: scalar, y: scalar + 1n }),
    },
  };
}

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
  const { record } = await prepareSignedBirth(options({ deviceKeys }));
  const name = record.deviceKey ?? assert.fail('no device key');
  const { authenticator, webauthn } = fakeAuthenticator();
  const store = memoryStore();
  const run = registerPasskey({
    record,
    store,
    deviceKeys,
    site: {
      ...site,
      platform: fakePlatform(webauthn),
      rpName: 'Passport',
      user: { name: 'alice', displayName: 'Alice' },
      ...over,
    },
  });
  return { record, name, deviceKeys, authenticator, store, run };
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
  let reads = 0;
  const passkey = {
    readPrf: async (inputs: { first?: Uint8Array }) => {
      reads++;
      return { ...(inputs.first && { first: prf(inputs.first) }), userVerified: true };
    },
  };
  same(
    await openSignedBirth({ ledger, circuits, record: registered, deviceKeys, passkey }),
    record,
  );
  assert.equal(reads, 1);
  await assert.rejects(openSignedBirth({ ledger, circuits, record, deviceKeys }), {
    code: 'DEVICE_KEY_LOST',
  });
  assert.equal(deviceKeys.keys.has(name), false);
});

test('a registration whose record is not stored keeps the device key', async () => {
  const { name, deviceKeys, store, run } = await register();
  store.set = () => Promise.reject(new Error('quota'));
  await assert.rejects(run, /quota/);
  assert.equal(deviceKeys.keys.has(name), true);
});

test('a passkey whose assertion is outside the profile is refused before its record is saved', async () => {
  const { record, name, deviceKeys, authenticator, store, run } = await register();
  authenticator.getClientData = (json) => Uint8Array.of(...json, 0x20);
  await assert.rejects(run, { code: 'ASSERTION_PROFILE', reason: 'client-data' });
  assert.equal((await loadRecord(store, record.address))?.passkey, undefined);
  assert.equal(deviceKeys.keys.has(name), true, 'the secrets stay under the device key');
});

test('a site whose policy is not the one of the boot is refused before any prompt', async () => {
  const { authenticator, run } = await register({ rpId: 'other.test' });
  await assert.rejects(run, { code: 'PASSKEY_REFUSED', reason: 'origin' });
  assert.equal(authenticator.prompts, 0);
});

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

test(
  'with the compiled module, the deploy holds mode 1, the record network, and the record boot',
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
    // The module reads state through compact-runtime, a different WASM instance from the ledger's.
    const runtime = await import('@midnight-ntwrk/compact-runtime');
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
