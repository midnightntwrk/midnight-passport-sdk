import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { p256 } from '@noble/curves/nist.js';
import type { ChargedState } from '@midnight-ntwrk/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import { webauthnPolicy } from '@midnight-ntwrk/mn-passport-core';
import {
  Kernel,
  planBirth,
  prepareSignedBirth,
  registerPasskey,
  type AccSignedBirthModule,
  type SignedBirthRecord,
} from '@midnight-ntwrk/mn-passport-owner';
import {
  signedActivationArguments,
  signedActivationCall,
  type SignedActivationOptions,
} from '../dist/deploy/activate.js';
import { contractPoint, contractPolicy } from '../dist/deploy/birth.js';
import { TemporaryBootKey } from '../dist/kernel/boot-key.js';
import { memoryDeviceKeys, memoryStore } from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, site } from './fake-webauthn.js';
import { LEDGER_PARAMETERS_HEX } from './fixtures/ledger-parameters.js';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const secretKey = new Uint8Array(32).fill(5);
const policy = webauthnPolicy(site.rpId, site.origin);

const record: SignedBirthRecord = {
  version: 2,
  networkId: 'undeployed',
  address: 'ab'.repeat(32),
  deploy: '',
  plan: { waveOne: ['activate_initial_passkey'], updates: [] },
  network: '01'.repeat(32),
  boot: '02'.repeat(32),
  policy: { rpIdHash: hex(policy.rpIdHash), origin: policy.origin },
  deviceKey: undefined,
  staleDeviceKey: undefined,
  authority: { publicKey: '', wrap: '' },
  viewing: { publicKey: '', wrap: '' },
  temporary: { publicKey: '', wrap: '' },
  passkey: {
    credentialId: '01'.repeat(16),
    publicKey: hex(p256.getPublicKey(secretKey, false).subarray(1)),
  },
  registering: undefined,
  inFlight: undefined,
};

test('a passkey assertion that the contract would refuse is never approved by the temporary key', async () => {
  let approvals = 0;
  const circuits = {
    derive_signed_boot_intent: () => new Uint8Array(32).fill(3),
    challenge_signed_boot_passkey: () => new Uint8Array(32).fill(4),
    challenge_signed_boot_jubjub: () => {
      approvals++;
      return new Uint8Array(32);
    },
    compute_public_point_with_jubjub: (scalar: bigint) => ({ x: scalar, y: scalar }),
  };
  const { authenticator, webauthn } = fakeAuthenticator(secretKey);
  authenticator.signingKey = new Uint8Array(32).fill(6);
  await assert.rejects(
    signedActivationArguments(record, {
      circuits,
      temporary: TemporaryBootKey.create(circuits),
      site: { ...site, platform: fakePlatform(webauthn) },
    }),
    { code: 'ASSERTION_PROFILE', reason: 'signature' },
  );
  assert.equal(authenticator.prompts, 1);
  assert.equal(approvals, 0);
});

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

interface Compiled {
  Contract: new (witnesses: object) => AccSignedBirthModule['contract'] & {
    readonly impureCircuits: Record<
      string,
      (
        context: unknown,
        ...args: unknown[]
      ) => Promise<{
        readonly context: {
          readonly callContext: { readonly currentQueryContext: { readonly state: ChargedState } };
        };
      }>
    >;
  };
  pureCircuits: AccSignedBirthModule['pureCircuits'] &
    SignedActivationOptions['circuits'] & {
      derive_device_entry_with_p256(...args: unknown[]): Uint8Array;
    };
  ledger(state: ChargedState): {
    readonly booted: boolean;
    readonly devices: { member(entry: Uint8Array): boolean };
  };
}

test(
  'with the compiled module, a mode 1 birth activates its registered passkey, and a rebuild asks once',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const artifact = await openAccArtifact(
      async (path) =>
        new Uint8Array(await readFile(path === MANIFEST_FILE ? MANIFEST : join(dir ?? '', path))),
    );
    // Its own name, because test files run at the same time.
    const copy = new URL('acc-module-signed-activate.js', import.meta.url);
    await writeFile(copy, await artifact.read('contract/index.js'));
    const compiled = (await import(copy.href)) as Compiled;
    const runtime = await import('@midnight-ntwrk/compact-runtime');
    const noCoin = { held_coin: () => assert.fail('no coin read') };
    const deviceKeys = memoryDeviceKeys();
    const store = memoryStore();
    const { authenticator, webauthn } = fakeAuthenticator(secretKey);
    const passkeySite = { ...site, platform: fakePlatform(webauthn) };
    const birth = await prepareSignedBirth({
      ledger,
      kernel: new Kernel(),
      module: { contract: new compiled.Contract(noCoin), pureCircuits: compiled.pureCircuits },
      plan: planBirth({ manifest: artifact.manifest, arm: 'p256', price: () => 0, mode: 1 }),
      verifierKey: (circuit) => artifact.read(`keys/${circuit}.verifier`),
      networkId: 'undeployed',
      network: { caip2Id: 'midnight:undeployed', genesisHash: new Uint8Array(32).fill(9) },
      allowUnregistered: true,
      site: passkeySite,
      deviceKeys,
      randomBytes: (n) => new Uint8Array(randomBytes(n)),
    });
    const { record } = await registerPasskey({
      record: birth.record,
      store,
      deviceKeys,
      site: { ...passkeySite, rpName: 'Passport', user: { name: 'a', displayName: 'A' } },
    });
    const tx = ledger.Transaction.deserialize(
      'signature',
      'pre-proof',
      'pre-binding',
      Buffer.from(record.deploy, 'hex'),
    );
    const deploy = [...(tx.intents?.values() ?? [])].flatMap((i) => i.actions)[0];
    assert.ok(deploy instanceof ledger.ContractDeploy);
    const options = {
      circuits: compiled.pureCircuits,
      temporary: birth.temporary,
      site: passkeySite,
    };

    const context = runtime.createCircuitContext({
      circuitId: 'activate_initial_passkey',
      contractAddress: record.address,
      coinPublicKeyOrZswapState: { bytes: new Uint8Array(32) },
      // The module reads state through compact-runtime, a different WASM instance from the ledger's.
      contractState: runtime.ContractState.deserialize(deploy.initialState.serialize()).data,
      privateState: undefined,
    });
    const impure = new compiled.Contract(noCoin).impureCircuits.activate_initial_passkey;
    assert.ok(impure);
    const done = await impure(context, ...(await signedActivationArguments(record, options)));
    const after = compiled.ledger(done.context.callContext.currentQueryContext.state);
    const entry = compiled.pureCircuits.derive_device_entry_with_p256(
      { bytes: Buffer.from(record.address, 'hex') },
      contractPoint(Buffer.from(record.passkey?.publicKey ?? '', 'hex')),
      contractPolicy(policy),
      0n,
      0n,
    );
    assert.equal(after.booted, true);
    assert.ok(after.devices.member(entry), 'the passkey is the device at use counter 0');

    const build = signedActivationCall({
      ...options,
      artifact,
      contract: compiled.Contract,
      networkId: 'undeployed',
    });
    const block = { height: 1, hash: '00'.repeat(32) };
    const inputs = {
      state: { address: record.address, bytes: deploy.initialState.serialize(), block },
      ledgerParameters: Buffer.from(LEDGER_PARAMETERS_HEX, 'hex'),
      zswapChainState: new ledger.ZswapChainState().serialize(),
      block,
    };
    const prompts = authenticator.prompts;
    const first = await build(record, inputs, 300);
    const again = await build(record, inputs, 300);
    assert.ok(first.length > 0 && again.length > 0);
    assert.equal(authenticator.prompts - prompts, 1);
  },
);
