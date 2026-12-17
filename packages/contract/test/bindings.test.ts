import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  ACC_MANIFEST_SHA256,
  AccountStateError,
  AmbiguousBindingError,
  ArtifactPinError,
  MANIFEST_FILE,
  openAccBuild,
  identifyBinding,
  ArtifactIntegrityError,
  UnknownBindingError,
  type BindingRow,
} from '@midnight-ntwrk/mn-passport-contract';
import { identifyIn } from '../dist/bindings.js';

interface Manifest {
  circuits: Record<'shared' | 'jubjub' | 'k256' | 'p256', string[]>;
  waveOne: Record<'jubjub' | 'k256' | 'p256', string[]>;
  files: Record<string, { size: number; sha256: string }>;
}

const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');
const PIN_BYTES = new Uint8Array(
  await readFile(new URL('../generated/passport-manifest.json', import.meta.url)),
);
const parse = (bytes: Uint8Array): Manifest =>
  JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
const key = (m: Manifest, circuit: string): string =>
  m.files[`keys/${circuit}.verifier`]?.sha256 ?? assert.fail(`no key for ${circuit}`);

// A later build that changes the activation keys of the pin.
const CHANGED = [
  'activate_initial_passkey',
  'activate_initial_device_with_jubjub',
  'activate_initial_device_with_k256',
  'activate_initial_device_with_p256',
  'recover_finalise',
];

function fixtureBytes(): Uint8Array {
  const m = parse(PIN_BYTES);
  for (const c of CHANGED) m.files[`keys/${c}.verifier`] = { size: 1, sha256: sha(c) };
  return new TextEncoder().encode(JSON.stringify(m));
}

function setup(bootBytes: Uint8Array) {
  const boot = sha(bootBytes);
  const bytes = new Map([
    [ACC_MANIFEST_SHA256, PIN_BYTES],
    [boot, bootBytes],
  ]);
  const table: BindingRow[] = [
    { manifestHash: ACC_MANIFEST_SHA256, status: 'supported' },
    { manifestHash: boot, status: 'current' },
  ];
  const readFor = (row: BindingRow) => async (path: string) => {
    assert.equal(path, MANIFEST_FILE);
    return bytes.get(row.manifestHash) ?? assert.fail('unknown row');
  };
  const account = (m: Uint8Array, circuits: readonly string[]) =>
    new Map(circuits.map((c) => [c, key(parse(m), c)]));
  const identify = (onChain: ReadonlyMap<string, string>) => identifyIn(table, onChain, readFor);
  return { boot, account, identify, readFor, table };
}

const pin = parse(PIN_BYTES);
const DEPOSITS = ['deposit_unshielded', 'deposit_shielded'];

test('each of two builds identifies its own wave-1 accounts, by the activation key', async () => {
  const { boot, account, identify } = setup(fixtureBytes());
  const onPin = await identify(account(PIN_BYTES, pin.waveOne.p256));
  assert.equal(onPin.artifact.binding.manifestHash, ACC_MANIFEST_SHA256);
  assert.equal(onPin.status, 'supported');
  assert.equal(onPin.arms.p256, 'partial');
  for (const wave of [pin.waveOne.p256, [...DEPOSITS, 'activate_initial_passkey']]) {
    const onBoot = await identify(account(fixtureBytes(), wave));
    assert.equal(onBoot.artifact.binding.manifestHash, boot);
    assert.equal(onBoot.status, 'current');
  }
});

test('a one-arm account is identified, and its missing arms are listed', async () => {
  const { account, identify } = setup(fixtureBytes());
  const id = await identify(account(PIN_BYTES, [...pin.circuits.shared, ...pin.circuits.p256]));
  assert.deepEqual(
    [id.arms.shared, id.arms.p256, id.arms.k256],
    ['complete', 'complete', 'absent'],
  );
  assert.deepEqual(id.missing.k256, pin.circuits.k256);
});

test('a born account reads p256 complete without the legacy activation', async () => {
  const { account, identify } = setup(fixtureBytes());
  const born = pin.circuits.p256.filter((c) => c !== 'activate_initial_device_with_p256');
  const id = await identify(account(PIN_BYTES, [...pin.circuits.shared, ...born]));
  assert.equal(id.arms.p256, 'complete');
});

test('an account with only the keys that both builds share is ambiguous, never a pick', async () => {
  const { boot, account, identify } = setup(fixtureBytes());
  await assert.rejects(
    identify(account(PIN_BYTES, DEPOSITS)),
    (e: unknown) =>
      e instanceof AmbiguousBindingError &&
      e.code === 'BINDING_AMBIGUOUS' &&
      e.manifestHashes.join() === [ACC_MANIFEST_SHA256, boot].join(),
  );
});

test('a foreign key, a name that the build does not list, or no key is unknown', async () => {
  const { account, identify } = setup(fixtureBytes());
  const foreign = account(PIN_BYTES, pin.waveOne.p256).set('deposit_unshielded', sha('x'));
  // Without the extra name, the account is a pin account.
  const unlisted = account(PIN_BYTES, pin.waveOne.p256).set('unlisted', sha('unlisted'));
  for (const onChain of [foreign, unlisted, new Map<string, string>()]) {
    await assert.rejects(identify(onChain), UnknownBindingError);
  }
});

test('a row whose reader serves another manifest fails the whole call', async () => {
  const { account, readFor, table } = setup(fixtureBytes());
  const swapped = (row: BindingRow) => readFor(table.find((r) => r !== row) ?? row);
  await assert.rejects(
    identifyIn(table, account(PIN_BYTES, pin.waveOne.p256), swapped),
    ArtifactPinError,
  );
});

const earlierFile = process.env.PASSPORT_EARLIER_MANIFEST;

test(
  'a real earlier-build manifest differs from the pin in each wave-1 activation key',
  { skip: !earlierFile && 'set PASSPORT_EARLIER_MANIFEST to the manifest of an earlier build' },
  async () => {
    const real = new Uint8Array(await readFile(earlierFile ?? ''));
    const { boot, account, identify } = setup(real);
    for (const arm of ['jubjub', 'k256', 'p256'] as const) {
      const onPin = await identify(account(PIN_BYTES, pin.waveOne[arm]));
      assert.equal(onPin.artifact.binding.manifestHash, ACC_MANIFEST_SHA256);
      const onEarlier = await identify(account(real, parse(real).waveOne[arm]));
      assert.equal(onEarlier.artifact.binding.manifestHash, boot);
    }
    await assert.rejects(identify(account(real, DEPOSITS)), AmbiguousBindingError);
  },
);

test('an opened build checks each account with the same pinned manifest', async () => {
  const reads: string[] = [];
  const read = async (path: string) => {
    reads.push(path);
    return PIN_BYTES;
  };
  const expectedVk = Object.fromEntries(
    Object.entries(pin.files)
      .filter(([path]) => path.endsWith('.verifier'))
      .map(([path, file]) => [path.slice(5, -9), file.sha256]),
  );
  const module = { Contract: Object, pureCircuits: {}, ledger: () => ({}), expectedVk };
  const build = await openAccBuild(read, async () => module);
  const { account } = setup(fixtureBytes());
  assert.equal(
    (await identifyBinding(account(PIN_BYTES, pin.waveOne.p256), build.readFor)).artifact,
    build.artifact,
  );
  await assert.rejects(identifyBinding(new Map(), build.readFor), UnknownBindingError);
  assert.throws(() => build.owner.module.ledger(new Uint8Array()), AccountStateError);
  assert.deepEqual(reads, [MANIFEST_FILE]);
  await assert.rejects(
    openAccBuild(read, async () => ({ ...module, expectedVk: {} })),
    ArtifactIntegrityError,
  );
});
