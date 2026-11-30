import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChargedState } from '@midnight-ntwrk/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import { createCoinStore, deviceChallenge, webauthnPolicy } from '@midnight-ntwrk/mn-passport-core';
import {
  ownerCallArguments,
  ownerChallenge,
  type OwnerCall,
  type OwnerSigner,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  AccountMismatchError,
  createPasskey,
  Kernel,
  passkeySigner,
  planBirth,
  prepareSignedBirth,
  registerPasskey,
  type AccSignedBirthModule,
  type SignedActivationOptions,
} from '@midnight-ntwrk/mn-passport-owner';
import { approveActivation, signedActivationArguments } from '../dist/deploy/activate.js';
import { contractPoint, contractPolicy } from '../dist/deploy/birth.js';
import { fakeEntry, fakePureCircuits, memoryDeviceKeys, memoryStore } from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, site } from './fake-webauthn.js';

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

interface CallResult {
  readonly result: unknown;
  readonly context: {
    readonly callContext: {
      readonly currentQueryContext: { readonly state: ChargedState };
      readonly currentZswapLocalState: {
        readonly inputs: unknown[];
        readonly outputs: { readonly coinInfo: { readonly value: bigint } }[];
      };
    };
  };
}
interface Compiled {
  Contract: new (witnesses: object) => AccSignedBirthModule['contract'] & {
    readonly impureCircuits: Record<
      string,
      (context: unknown, ...args: unknown[]) => Promise<CallResult>
    >;
  };
  pureCircuits: AccSignedBirthModule['pureCircuits'] &
    SignedActivationOptions['circuits'] & {
      derive_device_entry_with_p256(
        self: { readonly bytes: Uint8Array },
        pk: object,
        policy: object,
        epoch: bigint,
        counter: bigint,
      ): Uint8Array;
    };
  ledger(state: ChargedState): {
    readonly auth_nonce: bigint;
    readonly inbox_count: bigint;
    readonly device_epoch: bigint;
    readonly devices: { member(entry: Uint8Array): boolean };
  };
}

async function newPasskey(secretKey?: Uint8Array<ArrayBuffer>) {
  const { authenticator, webauthn } = fakeAuthenticator(secretKey);
  const passkeySite = { ...site, platform: fakePlatform(webauthn) };
  const { passkey } = await createPasskey({
    ...passkeySite,
    rpName: 'Passport',
    user: { name: 'a', displayName: 'A' },
    userId: new Uint8Array(32).fill(0xab),
  });
  return { authenticator, passkey, passkeySite };
}

test('the passkey signs at the counter of its live entry in the ledger epoch, and without one it stops before the prompt', async () => {
  const { authenticator, passkey, passkeySite } = await newPasskey();
  const module = { pureCircuits: fakePureCircuits };
  const signer = passkeySigner({ ...passkeySite, ...passkey, module });
  const address = 'ab'.repeat(32);
  const pk = contractPoint(passkey.publicKey);
  const state = (deviceEpoch: bigint, entries: readonly string[]) => ({
    address,
    authNonce: 3n,
    deviceEpoch,
    devices: { member: (e: Uint8Array) => entries.includes(Buffer.from(e).toString('hex')) },
  });
  const counterOf = async (deviceEpoch: bigint, entry: string): Promise<unknown> =>
    Reflect.get(
      Object(await signer.authorize(challenge, state(deviceEpoch, [entry]))),
      'use_counter',
    );
  const challenge = new Uint8Array(32).fill(2);
  const prompts = authenticator.prompts;
  // One device: its entry is at `auth_nonce`.
  assert.equal(await counterOf(0n, fakeEntry(address, pk, 0n, 3n)), 3n);
  // Another device signed twice since this passkey's last call.
  assert.equal(await counterOf(0n, fakeEntry(address, pk, 0n, 1n)), 1n);
  // A passkey enrolled after a recovery.
  assert.equal(await counterOf(1n, fakeEntry(address, pk, 1n, 0n)), 0n);
  await assert.rejects(
    signer.authorize(challenge, state(1n, [fakeEntry(address, pk, 0n, 0n)])),
    AccountMismatchError,
  );
  await assert.rejects(signer.authorize(challenge, state(0n, [])), AccountMismatchError);
  assert.equal(authenticator.prompts - prompts, 3);
});

test(
  'with the compiled module, the passkey signer and the owner call arguments pass the p256 circuits, also for a second passkey after a removal',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const artifact = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(await readFile(MANIFEST))
        : new Uint8Array(await readFile(join(dir ?? '', path))),
    );
    // Its own name, because test files run at the same time.
    const copy = new URL('acc-module-owner-call.js', import.meta.url);
    await writeFile(copy, await artifact.read('contract/index.js'));
    const compiled = (await import(copy.href)) as Compiled;
    const runtime = await import('@midnight-ntwrk/compact-runtime');

    const noCoin = { held_coin: () => assert.fail('no coin read') };
    const { authenticator, webauthn } = fakeAuthenticator();
    const passkeySite = { ...site, platform: fakePlatform(webauthn) };
    const deviceKeys = memoryDeviceKeys();
    const birth = await prepareSignedBirth({
      ledger,
      kernel: new Kernel(),
      module: { contract: new compiled.Contract(noCoin), pureCircuits: compiled.pureCircuits },
      plan: planBirth({ manifest: artifact.manifest, arm: 'p256', price: () => 0 }),
      verifierKey: (circuit) => artifact.read(`keys/${circuit}.verifier`),
      networkId: 'undeployed',
      network: { caip2Id: 'midnight:undeployed', genesisHash: new Uint8Array(32).fill(9) },
      allowUnregistered: true,
      site: passkeySite,
      deviceKeys,
      randomBytes: (n) => new Uint8Array(randomBytes(n)),
    });
    const { record, passkey } = await registerPasskey({
      record: birth.record,
      store: memoryStore(),
      deviceKeys,
      site: { ...passkeySite, rpName: 'Passport', user: { name: 'a', displayName: 'A' } },
    });
    const signer = passkeySigner({ ...passkeySite, ...passkey, module: compiled });
    const policy = contractPolicy(webauthnPolicy(site.rpId, site.origin));
    const coinPublicKey = { bytes: new Uint8Array(randomBytes(32)) };
    const { address } = record;
    const tx = ledger.Transaction.deserialize(
      'signature',
      'pre-proof',
      'pre-binding',
      Buffer.from(record.deploy, 'hex'),
    );
    const deploy = [...(tx.intents?.values() ?? [])].flatMap((i) => i.actions)[0];
    assert.ok(deploy instanceof ledger.ContractDeploy);
    // The module reads state through compact-runtime, a different WASM instance from the ledger's.
    let state = runtime.ContractState.deserialize(deploy.initialState.serialize()).data;
    const run = async (witnesses: object, circuit: string, args: readonly unknown[]) => {
      const context = runtime.createCircuitContext({
        circuitId: circuit,
        contractAddress: address,
        coinPublicKeyOrZswapState: coinPublicKey,
        contractState: state,
        privateState: undefined,
      });
      const impure = new compiled.Contract(witnesses).impureCircuits[circuit];
      assert.ok(impure, circuit);
      const done = await impure(context, ...args);
      state = done.context.callContext.currentQueryContext.state;
      return done;
    };
    const authorize = (by: OwnerSigner, challenge: (authNonce: bigint) => Uint8Array) => {
      const { auth_nonce: authNonce, device_epoch: deviceEpoch, devices } = compiled.ledger(state);
      return by.authorize(challenge(authNonce), { address, authNonce, deviceEpoch, devices });
    };
    const signed = async (call: OwnerCall, witnesses: object = noCoin, by = signer) => {
      const auth = await authorize(by, (authNonce) =>
        ownerChallenge(call, { address, publicKey: by.publicKey, authNonce }),
      );
      return run(witnesses, `${call.circuit}_with_p256`, ownerCallArguments(call, auth));
    };
    const temporary = birth.temporary;
    const activation = { circuits: compiled.pureCircuits, temporary, site: passkeySite };
    await run(
      noCoin,
      'activate_initial_passkey',
      signedActivationArguments(await approveActivation(record, activation), activation),
    );
    const prompts = authenticator.prompts;

    const color = new Uint8Array(32).fill(4);
    const store = createCoinStore();
    // A local run checks no tree membership, so any position stands for the chain's.
    store.hold({ nonce: new Uint8Array(32).fill(1), color, value: 50n }, 9n);
    const coin = store.select(color, 20n);
    assert.ok(coin);
    const recipient = {
      kind: 'shielded' as const,
      coinPublicKey: new Uint8Array(32).fill(8),
      encryptionPublicKey: new Uint8Array(32).fill(6),
    };
    const { heldCoinWitness } = await import('@midnight-ntwrk/mn-passport-core');
    const spent = await signed(
      { circuit: 'withdraw_shielded', color, amount: 20n, recipient, coin, store },
      heldCoinWitness(store, coin),
    );
    const zswap = spent.context.callContext.currentZswapLocalState;
    assert.deepEqual(zswap.inputs, [{ nonce: coin.nonce, color, value: 50n, mt_index: 9n }]);
    const outputs = zswap.outputs;
    assert.deepEqual(
      outputs.map((o) => o.coinInfo.value),
      [20n, 30n],
    );
    // The change that `buildOwnerCall` reads from the circuit result.
    assert.deepEqual(
      [
        Reflect.get(Object(spent.result), 'is_some'),
        Reflect.get(Object(Reflect.get(Object(spent.result), 'value')), 'value'),
      ],
      [true, 30n],
    );

    const before = compiled.ledger(state).inbox_count;
    await signed({ circuit: 'append_inbox', entry: new Uint8Array(192).fill(3) });
    assert.equal(compiled.ledger(state).inbox_count, before + 1n);
    assert.equal(compiled.ledger(state).auth_nonce, 2n);
    assert.equal(authenticator.prompts - prompts, 2);

    const second = await newPasskey(new Uint8Array(32).fill(6));
    const secondSigner = passkeySigner({
      ...second.passkeySite,
      ...second.passkey,
      module: compiled,
    });
    const entryOf = (publicKey: Uint8Array, counter: bigint) =>
      compiled.pureCircuits.derive_device_entry_with_p256(
        { bytes: new Uint8Array(Buffer.from(address, 'hex')) },
        contractPoint(publicKey),
        policy,
        0n,
        counter,
      );
    const deviceCall = async (
      by: OwnerSigner,
      operation: 'add_device' | 'remove_device',
      entry: Uint8Array,
    ) => {
      const context = { address, publicKey: by.publicKey };
      const auth = await authorize(
        by,
        (authNonce) =>
          deviceChallenge('p256', operation, { entry }, { ...context, authNonce }).bytes,
      );
      await run(noCoin, `${operation}_with_p256`, [entry, auth]);
    };
    await deviceCall(signer, 'add_device', entryOf(second.passkey.publicKey, 0n));
    // The second passkey's entry is at counter 0 while `auth_nonce` is 3.
    await deviceCall(secondSigner, 'remove_device', entryOf(passkey.publicKey, 3n));
    await signed(
      { circuit: 'append_inbox', entry: new Uint8Array(192).fill(4) },
      noCoin,
      secondSigner,
    );
    assert.equal(compiled.ledger(state).auth_nonce, 5n);
  },
);
