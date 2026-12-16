import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ContractState,
  createCircuitContext,
  createConstructorContext,
  ecMulGenerator,
  sampleContractAddress,
} from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  ACC_MODULE_FILE,
  AccountStateError,
  ArtifactIntegrityError,
  MANIFEST_FILE,
  loadAccModule,
  openAccArtifact,
  type AccArtifact,
  type AccModule,
  type AccountState,
} from '@midnight-ntwrk/mn-passport-contract';

const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

async function fakeArtifact(): Promise<AccArtifact> {
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      schema: 1,
      source: { repository: 'r', commit: 'c', path: 'p' },
      toolchain: {
        compiler: '0.36.1',
        compilerCommit: 'a',
        language: 'l',
        runtime: 'r',
        zkir: 'z',
      },
      originLength: 21,
      circuits: { shared: ['a'], jubjub: [], k256: [], p256: ['b'] },
      waveOne: { jubjub: [], k256: [], p256: ['a'] },
      files: {
        'keys/a.verifier': { size: 1, sha256: sha('a') },
        'keys/b.verifier': { size: 1, sha256: sha('b') },
        'zkir/a.bzkir': { size: 1, sha256: sha('z') },
      },
    }),
  );
  return openAccArtifact(async () => manifest, sha(manifest));
}

const bytes = (fill: number, length = 32): Uint8Array => new Uint8Array(length).fill(fill);
const point = (x: bigint): { x: bigint; y: bigint } => ({ x, y: x + 1n });
const scope = {
  op_withdraw_unshielded: true,
  op_withdraw_shielded: false,
  op_withdraw_shielded_to_contract: true,
  read: false,
  object_commit: bytes(0x11),
  per_call_cap: 21n,
  cap: 22n,
  expires_at: 23n,
  rp_commit: bytes(0x12),
  read_pk_hash: bytes(0x13),
  window_len: 24n,
  window_cap: 25n,
  caller_commit: bytes(0x14),
};
const grant = {
  epoch: 11n,
  gen: 12n,
  issued_at: 13n,
  nonce: 14n,
  spent_commit: bytes(0x15),
  window_start: 15n,
  window_spent: 16n,
  active: true,
  scope,
};
// The shape of the generated `Ledger` type, with a different value in each field.
const LEDGER = {
  auth_nonce: 1n,
  devices: new Set([bytes(0xd1), bytes(0xd2)]),
  device_epoch: 2n,
  grants: new Map([[bytes(0x61), grant]]),
  grant_generation: 3n,
  recovery_pk: point(4n),
  recovery_phi: new Map([
    [2n, 6n],
    [1n, 5n],
    [3n, 7n],
  ]),
  recovery_phi_len: 2n,
  recovery_session: bytes(0x51),
  recovery_wrap: bytes(0x52, 64),
  recovery_version: 8n,
  pending_recovery: true,
  pending_entry: bytes(0x53),
  pending_recovery_pk: point(9n),
  pending_not_before: 10n,
  veto_window: 600n,
  bootstrap_mode: 0n,
  bootstrap_network: bytes(0),
};
const EXPECTED: AccountState = {
  authNonce: 1n,
  devices: ['d1'.repeat(32), 'd2'.repeat(32)],
  deviceEpoch: 2n,
  grants: new Map([
    [
      '61'.repeat(32),
      {
        epoch: 11n,
        generation: 12n,
        issuedAt: 13n,
        nonce: 14n,
        spentCommit: bytes(0x15),
        windowStart: 15n,
        windowSpent: 16n,
        active: true,
        scope: {
          withdrawUnshielded: true,
          withdrawShielded: false,
          withdrawShieldedToContract: true,
          read: false,
          objectCommit: bytes(0x11),
          perCallCap: 21n,
          cap: 22n,
          expiresAt: 23n,
          rpCommit: bytes(0x12),
          readPkHash: bytes(0x13),
          windowLength: 24n,
          windowCap: 25n,
          callerCommit: bytes(0x14),
        },
      },
    ],
  ]),
  grantGeneration: 3n,
  bootstrapMode: 0,
  bootstrapNetwork: new Uint8Array(32),
  recovery: {
    publicKey: point(4n),
    phi: [5n, 6n],
    session: bytes(0x51),
    wrap: bytes(0x52, 64),
    version: 8n,
    vetoWindow: 600n,
    pending: { entry: '53'.repeat(32), publicKey: point(9n), notBefore: 10n },
  },
};

const fakeModule = (
  over: Record<string, unknown> = {},
  ledger: Record<string, unknown> = LEDGER,
): Record<string, unknown> => ({
  Contract: function Contract() {},
  ledger: () => ledger,
  expectedVk: { a: sha('a'), b: sha('b') },
  ...over,
});

const refused = (e: unknown): boolean =>
  e instanceof ArtifactIntegrityError && e.file === ACC_MODULE_FILE && e.reason === 'build';

test('a module of another build is refused', async () => {
  const artifact = await fakeArtifact();
  const cases = [
    { expectedVk: { a: sha('a'), b: sha('other') } },
    { expectedVk: { a: sha('a') } },
    { expectedVk: { a: sha('a'), b: sha('b'), c: sha('c') } },
    { ledger: undefined },
  ];
  for (const over of cases) {
    await assert.rejects(
      loadAccModule(artifact, async () => fakeModule(over)),
      refused,
    );
  }
});

test('the decoder gives each ledger field under its SDK name', async () => {
  const acc = await loadAccModule(await fakeArtifact(), async () => fakeModule());
  const { grants, ...rest } = await acc.decodeState(new ContractState().serialize());
  const { grants: expectedGrants, ...expectedRest } = EXPECTED;
  assert.deepEqual(rest, expectedRest);
  assert.deepEqual([...grants], [...expectedGrants]);
  const idle = { ...LEDGER, pending_recovery: false };
  const idleAcc = await loadAccModule(await fakeArtifact(), async () => fakeModule({}, idle));
  const state = await idleAcc.decodeState(new ContractState().serialize());
  assert.equal(state.recovery.pending, undefined);
  const signed = { ...LEDGER, bootstrap_mode: 1n, bootstrap_network: bytes(0x71) };
  const signedAcc = await loadAccModule(await fakeArtifact(), async () => fakeModule({}, signed));
  const boot = await signedAcc.decodeState(new ContractState().serialize());
  assert.equal(boot.bootstrapMode, 1);
  assert.deepEqual(boot.bootstrapNetwork, bytes(0x71));
});

test('bad state bytes or a ledger of another shape give AccountStateError', async () => {
  const artifact = await fakeArtifact();
  const acc = await loadAccModule(artifact, async () => fakeModule());
  await assert.rejects(acc.decodeState(Uint8Array.of(1, 2, 3)), AccountStateError);
  const bad = [
    { auth_nonce: 1 },
    { devices: new Set([bytes(1, 31)]) },
    { recovery_phi_len: 3n, recovery_phi: new Map([[1n, 5n]]) },
    { bootstrap_mode: 2n },
    { bootstrap_network: bytes(0x71, 31) },
    { bootstrap_mode: undefined, bootstrap_network: undefined },
  ];
  for (const patch of bad) {
    const odd = await loadAccModule(artifact, async () => fakeModule({}, { ...LEDGER, ...patch }));
    await assert.rejects(odd.decodeState(new ContractState().serialize()), AccountStateError);
  }
});

const dir = process.env.ACC_ARTIFACT_DIR;
const noDir = !dir && 'set ACC_ARTIFACT_DIR to the compiled ACC directory of the pin';

async function pinnedModule(
  t: TestContext,
): Promise<{ acc: AccModule; generated: Generated; reads: string[] }> {
  const root = dir ?? '';
  const reads: string[] = [];
  const artifact = await openAccArtifact(async (path) => {
    reads.push(path);
    return new Uint8Array(
      await readFile(
        path === MANIFEST_FILE
          ? new URL('../generated/passport-manifest.json', import.meta.url)
          : join(root, path),
      ),
    );
  });
  // Imports the checked bytes from inside the package, so that the runtime import resolves.
  const copy = await mkdtemp(fileURLToPath(new URL('./acc-module-', import.meta.url)));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await writeFile(join(copy, 'index.js'), await artifact.read(ACC_MODULE_FILE));
  const file = pathToFileURL(join(copy, 'index.js')).href;
  const acc = await loadAccModule(artifact, () => import(file));
  // The module's own types sit outside the workspace.
  return { acc, generated: (await import(file)) as Generated, reads };
}

test(
  'the pinned module loads in Node.js, fetches no key, and decodes a state that it made',
  { skip: noDir },
  async (t) => {
    const { acc, generated, reads } = await pinnedModule(t);
    const recoveryKey = ecMulGenerator(5n);
    const { state, devices } = await activatedState(generated, recoveryKey);
    const decoded = await acc.decodeState(state);
    assert.equal(decoded.authNonce, 0n);
    assert.deepEqual(decoded.devices, devices);
    assert.equal(decoded.devices.length, 1);
    assert.equal(decoded.grants.size, 0);
    assert.deepEqual(decoded.recovery.publicKey, { x: recoveryKey.x, y: recoveryKey.y });
    assert.deepEqual(decoded.recovery.wrap, bytes(4, 64));
    assert.equal(decoded.recovery.vetoWindow, 600n);
    assert.equal(decoded.recovery.pending, undefined);
    assert.equal(decoded.bootstrapMode, 0);
    assert.deepEqual(decoded.bootstrapNetwork, new Uint8Array(32));
    assert.deepEqual(reads, [MANIFEST_FILE, ACC_MODULE_FILE]);
  },
);

test('a signed-bootstrap deploy decodes its mode and network', { skip: noDir }, async (t) => {
  const { acc, generated } = await pinnedModule(t);
  const network = bytes(9);
  const deployed = await new generated.Contract({ held_coin: () => undefined }).initialState(
    createConstructorContext({}, '00'.repeat(32)),
    bytes(1),
    bytes(3),
    ecMulGenerator(5n),
    bytes(4, 64),
    600n,
    1n,
    network,
  );
  const decoded = await acc.decodeState(deployed.currentContractState.serialize());
  assert.equal(decoded.bootstrapMode, 1);
  assert.deepEqual(decoded.bootstrapNetwork, network);
  assert.deepEqual(decoded.devices, []);
});

// The parts of the generated module that the state below needs.
interface Generated {
  readonly Contract: new (witnesses: object) => {
    initialState(...args: unknown[]): Promise<{ currentContractState: ContractState }>;
    circuits: Record<
      string,
      (...args: unknown[]) => Promise<{ context: ReturnType<typeof createCircuitContext> }>
    >;
  };
  readonly ledger: (state: unknown) => { devices: Iterable<Uint8Array> };
  readonly pureCircuits: Record<string, (...args: unknown[]) => Uint8Array>;
}

/** A legacy deploy and its first device, as the module computes them with no proof. */
async function activatedState(
  { Contract, ledger, pureCircuits }: Generated,
  recoveryKey: ReturnType<typeof ecMulGenerator>,
): Promise<{ state: Uint8Array; devices: string[] }> {
  const call = (name: string, ...args: unknown[]): Uint8Array =>
    (pureCircuits[name] ?? assert.fail(name))(...args);
  const salt = bytes(1);
  const policy = { rp_id_hash: bytes(2), origin: bytes(0x61, 21) };
  const pk: unknown = (pureCircuits.compute_public_point_with_p256 ?? assert.fail())(7n);
  const contract = new Contract({ held_coin: () => undefined });
  const coin = '00'.repeat(32);
  const deployed = await contract.initialState(
    createConstructorContext({}, coin),
    call('derive_boot_commitment_with_p256', salt, pk, policy),
    bytes(3),
    recoveryKey,
    bytes(4, 64),
    600n,
    0n,
    new Uint8Array(32),
  );
  const state = deployed.currentContractState;
  const activate = contract.circuits.activate_initial_device_with_p256 ?? assert.fail();
  const { context } = await activate(
    createCircuitContext({
      circuitId: 'activate_initial_device_with_p256',
      contractAddress: sampleContractAddress(),
      coinPublicKeyOrZswapState: coin,
      contractState: state.data,
      privateState: {},
    }),
    pk,
    salt,
    policy,
  );
  state.data = context.callContext.currentQueryContext.state;
  return { state: state.serialize(), devices: [...ledger(state.data).devices].map(hex) };
}
