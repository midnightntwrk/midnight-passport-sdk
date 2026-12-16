import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChargedState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import { webauthnPolicy } from '@midnight-ntwrk/mn-passport-core';
import {
  ownerCallArguments,
  ownerChallenge,
  type OwnerCall,
  type OwnerSigner,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  Kernel,
  passkeySigner,
  planBirth,
  prepareSignedBirth,
  registerPasskey,
  type AccGrantModule,
  type AccK256Module,
  type AccSignedBirthModule,
  type SignedActivationOptions,
} from '@midnight-ntwrk/mn-passport-owner';
import { signedActivationArguments } from '../dist/deploy/activate.js';
import { contractPolicy } from '@midnight-ntwrk/mn-passport-core';
import { memoryDeviceKeys, memoryStore } from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, site } from './fake-webauthn.js';

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
export const dir = process.env.ACC_ARTIFACT_DIR;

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
export interface Compiled {
  Contract: new (witnesses: object) => AccSignedBirthModule['contract'] & {
    readonly impureCircuits: Record<
      string,
      (context: unknown, ...args: unknown[]) => Promise<CallResult>
    >;
  };
  pureCircuits: AccSignedBirthModule['pureCircuits'] &
    SignedActivationOptions['circuits'] &
    AccGrantModule['pureCircuits'] &
    AccK256Module['pureCircuits'] & {
      derive_grant_object_commit(
        salt: Uint8Array,
        color: Uint8Array,
        recipientKind: bigint,
        recipient: Uint8Array,
        maxCoinValue: bigint,
      ): Uint8Array;
      derive_grant_spent_commit(salt: Uint8Array, spent: bigint): Uint8Array;
      challenge_withdraw_unshielded_with_grant_jubjub(
        self: { readonly bytes: Uint8Array },
        sigR: { readonly x: bigint; readonly y: bigint },
        pk: { readonly x: bigint; readonly y: bigint },
        grantId: Uint8Array,
        issuedAt: bigint,
        color: Uint8Array,
        amount: bigint,
        recipient: { readonly bytes: Uint8Array },
        nonce: bigint,
        grindNonce: bigint,
      ): Uint8Array;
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

/** A born and activated account, run in process by the compiled module. */
export async function bornAccount(copyName: string) {
  const artifact = await openAccArtifact(async (path) =>
    path === MANIFEST_FILE
      ? new Uint8Array(await readFile(MANIFEST))
      : new Uint8Array(await readFile(join(dir ?? '', path))),
  );
  // Its own name, because test files run at the same time.
  const copy = new URL(copyName, import.meta.url);
  await writeFile(copy, await artifact.read('contract/index.js'));
  const compiled = (await import(copy.href)) as Compiled;
  const runtime = await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');

  const noCoin = { held_coin: () => assert.fail('no coin read') };
  const { authenticator, webauthn } = fakeAuthenticator();
  const passkeySite = { ...site, platform: fakePlatform(webauthn) };
  const deviceKeys = memoryDeviceKeys();
  const birth = await prepareSignedBirth({
    ledger,
    kernel: new Kernel(),
    module: { contract: new compiled.Contract(noCoin), pureCircuits: compiled.pureCircuits },
    plan: planBirth({ manifest: artifact.manifest, price: () => 0 }),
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
    circuits: compiled.pureCircuits,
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
  await run(noCoin, 'activate_initial_passkey', signedActivationArguments(record, activation));
  return {
    artifact,
    compiled,
    address,
    signer,
    authenticator,
    passkeySite,
    passkey,
    policy,
    noCoin,
    authorize,
    signed,
    run,
    state: () => state,
  };
}
