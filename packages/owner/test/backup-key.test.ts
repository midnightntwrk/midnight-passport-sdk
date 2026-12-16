import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ContractOperation, ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  MetadataConflictError,
  UpstreamError,
  createSoftwareKeyProvider,
  deviceChallenge,
  type Authorization,
  type CallInputs,
} from '@midnight-ntwrk/mn-passport-core';
import {
  buildDeviceCall,
  type OwnerSigner,
  type SignedCallInput,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  BackupKeyRefusedError,
  BackupMetadataMismatchError,
  enrollBackupKey,
  k256Signer,
  readBackupKey,
  type EnrollOptions,
  type K256KeyProvider,
} from '@midnight-ntwrk/mn-passport-owner';
import { contractPoint } from '@midnight-ntwrk/mn-passport-core';
import { bornAccount, dir } from './compiled-account.js';
import { fakeEntry, fakeK256Circuits, memoryMetadata } from './fake-chain.js';

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const manifestOnly = await openAccArtifact(async (path) => {
  assert.equal(path, MANIFEST_FILE, 'only the manifest is read');
  return new Uint8Array(await readFile(MANIFEST));
});
const address = 'ab'.repeat(32);
const block = { height: 1, hash: '00'.repeat(32) };

/** A k256 key that counts its prompts. `envelope` is what it claims and what it signs. */
function k256Key(envelope: 0 | 1 = 0, signs: 0 | 1 = envelope) {
  const key = createSoftwareKeyProvider({ scheme: 'k256', secretKey: new Uint8Array(32).fill(7) });
  const counted = { prompts: 0 };
  const provider: K256KeyProvider = {
    scheme: 'k256',
    envelope,
    publicKey: (options) => (counted.prompts++, key.publicKey(options)),
    sign: async (challenge, options): Promise<Authorization> => {
      counted.prompts++;
      const signed = await key.sign(challenge, options);
      return signed.scheme === 'k256' ? { ...signed, envelope: signs } : signed;
    },
  };
  return { provider, counted };
}

const noPasskey: OwnerSigner = {
  arm: 'p256',
  publicKey: new Uint8Array(64),
  authorize: () => assert.fail('no passkey prompt'),
};

/** An account whose ledger holds `live` as its device entries. */
function account(live: () => readonly string[], encKey = new Uint8Array(32).fill(1)) {
  const inputs: CallInputs = {
    state: { address, bytes: new ContractState().serialize(), block },
    ledgerParameters: new Uint8Array(),
    zswapChainState: new Uint8Array(),
    block,
  };
  return {
    artifact: manifestOnly,
    contract: class {
      readonly used: never = assert.fail('the module must not be used');
    },
    ledger: () => ({
      enc_key: encKey,
      auth_nonce: 3n,
      inbox_count: 0n,
      inbox: { member: () => false, lookup: () => new Uint8Array() },
      device_epoch: 0n,
      devices: { member: (e: Uint8Array) => live().includes(Buffer.from(e).toString('hex')) },
    }),
    indexer: { callInputs: async () => inputs },
    address,
    networkId: 'undeployed',
    ttlSeconds: 60,
    module: { pureCircuits: fakeK256Circuits },
  } satisfies Partial<EnrollOptions> & SignedCallInput;
}

function enrollOptions(
  over: Partial<EnrollOptions> & Pick<EnrollOptions, 'provider'>,
): EnrollOptions {
  return {
    ...account(() => []),
    indexer: { callInputs: () => assert.fail('no read') },
    isolation: 'environment-and-origin',
    passkey: noPasskey,
    prover: { prove: () => assert.fail('no proof') },
    sender: { send: () => assert.fail('no send') },
    metadata: memoryMetadata(),
    timeoutMs: 1000,
    ...over,
  };
}

const k256EntryOf = async (provider: K256KeyProvider, counter: bigint, envelope = 0n) => {
  const pk = contractPoint(await provider.publicKey());
  return fakeEntry(address, { x: pk.x, y: pk.y + envelope }, 0n, counter);
};

test('a provider that reports no isolation, or nothing, is refused before any read or prompt', async () => {
  const { provider, counted } = k256Key();
  const notIsolated = (e: unknown) =>
    e instanceof BackupKeyRefusedError && e.reason === 'not-isolated';
  await assert.rejects(
    enrollBackupKey(enrollOptions({ provider, isolation: 'none' })),
    notIsolated,
  );
  // A plain JS caller that leaves the field out.
  const unset = enrollOptions({ provider });
  Reflect.deleteProperty(unset, 'isolation');
  await assert.rejects(enrollBackupKey(unset), notIsolated);
  assert.equal(counted.prompts, 0);
});

test('envelope 1 cannot be selected: not at enrollment, not as a signer, not in a signature', async () => {
  const isEnvelope = (e: unknown) => e instanceof BackupKeyRefusedError && e.reason === 'envelope';
  const one = k256Key(1);
  await assert.rejects(enrollBackupKey(enrollOptions({ provider: one.provider })), isEnvelope);
  await assert.rejects(
    k256Signer({ provider: one.provider, module: { pureCircuits: fakeK256Circuits } }),
    isEnvelope,
  );
  assert.equal(one.counted.prompts, 0);

  // A provider that claims envelope 0 but signs on envelope 1.
  const liar = k256Key(0, 1);
  const signer = await k256Signer({
    provider: liar.provider,
    module: { pureCircuits: fakeK256Circuits },
  });
  const entry = await k256EntryOf(liar.provider, 0n);
  const state = {
    address,
    authNonce: 0n,
    deviceEpoch: 0n,
    devices: { member: (e: Uint8Array) => Buffer.from(e).toString('hex') === entry },
  };
  await assert.rejects(signer.authorize(new Uint8Array(32), state), isEnvelope);
  // The same key enrolled on envelope 1 is no live entry of this signer.
  const onOne = await k256EntryOf(liar.provider, 0n, 1n);
  await assert.rejects(
    signer.authorize(new Uint8Array(32), {
      ...state,
      devices: { member: (e) => Buffer.from(e).toString('hex') === onOne },
    }),
    (e: unknown) => e instanceof BackupKeyRefusedError && e.reason === 'not-enrolled',
  );
});

test('a live key costs no passkey prompt; the metadata is read back, and the read tells when it is stale', async () => {
  const { provider } = k256Key();
  let live: string[] = [];
  const chain = account(() => live);
  live = [await k256EntryOf(provider, 1n)];
  const metadata = memoryMetadata();
  const options = { ...enrollOptions({ provider }), ...chain, metadata };
  assert.deepEqual(await readBackupKey(options), { state: 'none' });

  // A store that gives back other bytes than were written.
  await assert.rejects(
    enrollBackupKey({
      ...options,
      metadata: {
        ...metadata,
        write: async (namespace, data, revision) => ({
          ...(await metadata.write(namespace, data, revision)),
          data: data.map((b, i) => (i === 10 ? b ^ 1 : b)),
        }),
      },
    }),
    BackupMetadataMismatchError,
  );
  const publicKey = await enrollBackupKey(options);
  const other = k256Key();
  await assert.rejects(
    enrollBackupKey(
      enrollOptions({ provider: other.provider, metadata, address: 'cd'.repeat(32) }),
    ),
    BackupMetadataMismatchError,
  );
  assert.equal(other.counted.prompts, 0);
  assert.equal(metadata.writes.length, 1, 'the retry confirmed the stored bytes');
  assert.deepEqual(await readBackupKey(options), { state: 'enrolled', publicKey, current: true });

  const rotated = account(() => live, new Uint8Array(32).fill(2));
  assert.deepEqual(await readBackupKey({ ...options, ...rotated }), {
    state: 'enrolled',
    publicKey,
    current: false,
  });
  const updated = { ...options, ...rotated };
  await enrollBackupKey(updated);
  assert.equal(metadata.writes.length, 2);
  const entry = metadata.writes[1] ?? assert.fail();
  await assert.rejects(
    enrollBackupKey({
      ...updated,
      provider: {
        ...provider,
        async publicKey() {
          await metadata.delete(entry.namespace, entry.revision);
          return publicKey;
        },
      },
    }),
    MetadataConflictError,
  );
  assert.equal(metadata.writes.length, 2);
  await enrollBackupKey(updated);
  assert.equal(metadata.writes.length, 3, 'a missing backup is repaired');
  live = [];
  assert.deepEqual(await readBackupKey(options), { state: 'none' });
  await assert.rejects(
    readBackupKey({ ...options, address: 'cd'.repeat(32) }),
    BackupMetadataMismatchError,
  );
});

test(
  'with the compiled module, an enrolled k256 key builds append_inbox_with_k256 on envelope 0, and a signature over c itself fails the circuit',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const born = await bornAccount('acc-module-backup-key.js');
    const { artifact, compiled, authenticator, noCoin } = born;
    const self = born.address;
    const prompts = authenticator.prompts;

    // The passkey adds the k256 entry at envelope 0, as `enrollBackupKey` does.
    const { provider } = k256Key();
    const pk = await provider.publicKey();
    const entry = compiled.pureCircuits.derive_device_entry_with_k256(
      { bytes: Buffer.from(self, 'hex') },
      contractPoint(pk),
      0n,
      0n,
      0n,
    );
    const auth = await born.authorize(
      born.signer,
      (authNonce) =>
        deviceChallenge(
          'p256',
          'add_device',
          { entry },
          { address: self, publicKey: born.signer.publicKey, authNonce },
        ).bytes,
    );
    await born.run(noCoin, 'add_device_with_p256', [entry, auth]);
    assert.equal(authenticator.prompts - prompts, 1);

    // The k256 call goes through the SDK's own build, which runs the circuit in midnight-js.
    const op = new ContractOperation();
    op.verifierKey = await artifact.read('keys/append_inbox_with_k256.verifier');
    const contractState = new ContractState();
    contractState.setOperation('append_inbox_with_k256', op);
    contractState.data = born.state();
    const inputs: CallInputs = {
      state: { address: self, bytes: contractState.serialize(), block },
      ledgerParameters: ledger.LedgerParameters.initialParameters().serialize(),
      zswapChainState: new ledger.ZswapChainState().serialize(),
      block,
    };
    const input = {
      artifact,
      contract: compiled.Contract,
      ledger: compiled.ledger,
      indexer: { callInputs: async () => inputs },
      address: self,
      networkId: 'undeployed',
      ttlSeconds: 60,
    };
    const call = { operation: 'append_inbox', entry: new Uint8Array(192).fill(5) } as const;
    const signer = await k256Signer({ provider, module: compiled });
    const built = await buildDeviceCall({ ...input, signer }, call);
    assert.equal(built.circuit, 'append_inbox_with_k256');
    assert.equal(built.authNonce, 1n);

    // A signer that hands the raw challenge to ECDSA, with no SHA-256 first.
    const { secp256k1 } = await import('@noble/curves/secp256k1.js');
    const raw = {
      ...signer,
      authorize: async (c: Uint8Array, s: Parameters<typeof signer.authorize>[1]) => ({
        useCounter: (await signer.authorize(c, s)).useCounter,
        signature: secp256k1.sign(c, new Uint8Array(32).fill(7), { prehash: false }),
      }),
    };
    await assert.rejects(buildDeviceCall({ ...input, signer: raw }, call), UpstreamError);
  },
);
