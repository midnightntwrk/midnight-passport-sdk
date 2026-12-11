import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  proverDisclosure,
  type ConsentAnswer,
  type TransactionStatus,
} from '@midnight-ntwrk/mn-passport-core';
import {
  Kernel,
  planBirth,
  type AccSignedBirthModule,
  type DeployProgress,
} from '@midnight-ntwrk/mn-passport-owner';
import {
  createFlow,
  stepTimer,
  type AccBuild,
  type FlowOptions,
  type StepLine,
} from '../dist/flow.js';
import {
  ACTIVATION,
  FakeChain,
  memoryDeviceKeys,
  memoryStore,
  stubModule,
  verifierKey,
} from '../../../packages/owner/dist-test/fake-chain.js';
import {
  fakeAuthenticator,
  fakePlatform,
  site,
} from '../../../packages/owner/dist-test/fake-webauthn.js';

const MANIFEST = new URL(
  '../../../packages/contract/generated/passport-manifest.json',
  import.meta.url,
);
const dir = process.env.ACC_ARTIFACT_DIR;
const closed = new Error('the page closed');
const unused = (): never => {
  throw new Error('not used');
};

const readFile_ = (path: string): Promise<Uint8Array> =>
  path === MANIFEST_FILE
    ? readFile(MANIFEST).then((b) => new Uint8Array(b))
    : dir === undefined
      ? Promise.reject(new Error(`no ACC file ${path} in CI`))
      : readFile(join(dir, path)).then((b) => new Uint8Array(b));

/** The pinned manifest with no compiled code: a lookup can only reach `deploying` at `deploy`. */
async function stubAcc(): Promise<AccBuild> {
  return {
    artifact: await openAccArtifact(readFile_),
    // No activation runs here, so the class is never built.
    Contract: Object,
    birth: stubModule(),
    lookup: {
      ledger: () => ({
        booted: false,
        device_epoch: 0n,
        auth_nonce: 0n,
        devices: { member: unused },
      }),
      pureCircuits: { derive_device_entry_with_p256: unused },
    },
    activation: { derive_signed_boot_intent: unused, challenge_signed_boot_passkey: unused },
    readFor: () => readFile_,
    plan: { waveOne: ['activate_initial_passkey'], updates: [] },
    verifierKey,
  };
}

interface Compiled {
  Contract: new (witnesses: object) => AccSignedBirthModule['contract'];
  pureCircuits: AccSignedBirthModule['pureCircuits'] &
    AccBuild['lookup']['pureCircuits'] &
    AccBuild['activation'];
  ledger(data: unknown): ReturnType<AccBuild['lookup']['ledger']>;
}

async function compiledAcc(): Promise<AccBuild> {
  const artifact = await openAccArtifact(readFile_);
  // Beside this test, so that it resolves compact-runtime from the workspace.
  const copy = new URL('acc-module-page.js', import.meta.url);
  await writeFile(copy, await artifact.read('contract/index.js'));
  const compiled = (await import(copy.href)) as Compiled;
  const runtime = await import('@midnight-ntwrk/compact-runtime');
  const noCoin = { held_coin: () => assert.fail('no coin read') };
  const read = (bytes: Uint8Array) =>
    compiled.ledger(runtime.ContractState.deserialize(bytes).data);
  return {
    artifact,
    Contract: compiled.Contract,
    birth: { contract: new compiled.Contract(noCoin), pureCircuits: compiled.pureCircuits },
    lookup: { ledger: read, pureCircuits: compiled.pureCircuits },
    activation: compiled.pureCircuits,
    readFor: () => readFile_,
    plan: planBirth({ manifest: artifact.manifest, price: () => 0 }),
    verifierKey: (circuit) => artifact.read(`keys/${circuit}.verifier`),
  };
}

/** One device: the store, the device keys, and the authenticator outlive a reload. */
function device(build: () => Promise<AccBuild> = stubAcc) {
  const chain = new FakeChain();
  const entries = new Map<string, Uint8Array>();
  const keys = memoryDeviceKeys();
  const { authenticator, webauthn } = fakeAuthenticator();
  const asked: string[] = [];
  const taps: string[] = [];
  let clock = 0;
  const page = (over: Partial<FlowOptions> & { answer?: ConsentAnswer; stopAt?: string } = {}) => {
    const lines: StepLine[] = [];
    const flow = createFlow({
      platform: {
        ...fakePlatform(webauthn),
        webauthn,
        store: memoryStore(entries),
        deviceKeys: keys,
      },
      ledger,
      acc: build,
      indexer: chain.indexer,
      sender: chain.sender,
      prover: chain.prover,
      networkId: 'undeployed',
      network: { caip2Id: 'midnight:undeployed', genesisHash: new Uint8Array(32).fill(9) },
      allowUnregistered: true,
      site: { ...site, rpName: 'Passport', user: { name: 'a', displayName: 'A' } },
      disclosure: proverDisclosure('Test prover'),
      ask: async (d) => (asked.push(d.version), over.answer ?? 'accepted'),
      tap: async (step) => {
        taps.push(`${step}@${String(authenticator.prompts)}`);
        // The person reads the screen for a minute before the press.
        clock += 60_000;
        if (step === over.stopAt) throw closed;
      },
      onLine: (line) => lines.push(line),
      timeoutMs: 1_000,
      sleep: async () => undefined,
      now: () => (clock += 1_000),
      ...over,
    });
    return { flow, lines };
  };
  // The send of the deploy fails, as a page closed before it would.
  const stopBeforeDeploy = () =>
    assert.rejects(
      page({ sender: { send: () => Promise.reject(closed), final: unused } }).flow.create(),
      closed,
    );
  return { chain, entries, keys, authenticator, asked, taps, page, stopBeforeDeploy };
}

test('a declined disclosure leaves no key, no record, and no prompt', async () => {
  const d = device();
  const { flow } = d.page({ answer: 'declined' });
  assert.equal((await flow.start()).state, 'none');
  await assert.rejects(flow.create(), { _tag: 'ProverConsentDeclinedError' });
  assert.deepEqual(
    [d.entries.size, d.keys.keys.size, d.authenticator.prompts, d.chain.submits.length],
    [0, 0, 0, 0],
  );
});

test('a new account deploys with no prompt, then prompts only after each tap, and counts each prompt', async () => {
  const d = device();
  const { flow, lines } = d.page({ stopAt: 'activate' });
  await assert.rejects(flow.create(), closed);
  assert.deepEqual(d.chain.sent, ['deploy']);
  assert.deepEqual(d.taps, ['passkey@0', 'activate@2']);
  // The registration asks for the create, then one sign-in.
  assert.equal(flow.prompts(), d.authenticator.prompts);
  assert.deepEqual(
    lines.map(({ step, prompts }) => [step, prompts]),
    [
      ['deploy', 0],
      ['passkey', 2],
    ],
  );
  const passkey = lines[1];
  assert.ok(passkey && passkey.seconds < 60, 'the wait for the tap is not part of the step');
});

test('a reload after a stop before the deploy resumes it, with one deploy, consent, and passkey', async () => {
  const d = device();
  await d.stopBeforeDeploy();
  const { flow } = d.page({ stopAt: 'activate' });
  const found = await flow.start();
  assert.ok(found.state === 'deploying' && found.step === 'deploy');
  await assert.rejects(flow.resume(found), closed);
  assert.deepEqual([d.chain.sent, d.authenticator.creates], [['deploy'], 1]);
  assert.equal(d.asked.length, 1, 'the stored consent covers the resume');
});

test('a wipe after a reload leaves no account and no device key', async () => {
  const d = device();
  await d.stopBeforeDeploy();
  const { flow } = d.page();
  assert.equal((await flow.start()).state, 'deploying');
  assert.equal(d.keys.keys.size, 1);
  await flow.wipe();
  assert.equal((await d.page().flow.start()).state, 'none');
  assert.deepEqual([d.entries.size, d.keys.keys.size], [0, 0]);
});

test('a wipe after a reload whose ACC load fails still deletes the device key', async () => {
  const d = device();
  await d.stopBeforeDeploy();
  const down = new Error('the ACC build is not reachable');
  const { flow } = d.page({ acc: () => Promise.reject(down) });
  await assert.rejects(flow.start(), down);
  await flow.wipe();
  assert.deepEqual([d.entries.size, d.keys.keys.size], [0, 0]);
});

test('a wipe while a run is open is refused, and the run keeps its record', async () => {
  const d = device();
  const wipes: Promise<void>[] = [];
  const wipe = async () => {
    const wiped = flow.wipe();
    wipes.push(wiped);
    await wiped.catch(() => undefined);
  };
  // One wipe while the ACC build loads, before any key, and one at the passkey tap.
  const { flow } = d.page({
    acc: async () => (await wipe(), stubAcc()),
    tap: async () => {
      await wipe();
      throw closed;
    },
  });
  await assert.rejects(flow.create(), closed);
  assert.equal(wipes.length, 2);
  for (const wiped of wipes) await assert.rejects(wiped, RangeError);
  assert.ok(d.entries.size > 0);
  assert.equal(d.keys.keys.size, 1);
  await flow.wipe();
  assert.deepEqual([d.entries.size, d.keys.keys.size], [0, 0]);
});

test(
  'with the compiled ACC, a wipe after a stop between the registration save and the key delete leaves no device key',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const d = device(compiledAcc);
    const remove = d.keys.delete;
    d.keys.delete = () => Promise.reject(closed);
    await assert.rejects(d.page().flow.create(), closed);
    d.keys.delete = remove;
    const { flow } = d.page();
    assert.equal((await flow.start()).state, 'deploying');
    assert.equal(d.keys.keys.size, 1);
    await flow.wipe();
    assert.deepEqual([d.entries.size, d.keys.keys.size], [0, 0]);
  },
);

test(
  'with the compiled ACC, a reload after registration activates with the saved passkey',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const d = device(compiledAcc);
    await assert.rejects(d.page({ stopAt: 'activate' }).flow.create(), closed);
    const { flow } = d.page({
      indexer: {
        ...d.chain.indexer,
        async callInputs(address) {
          const inputs = await d.chain.indexer.callInputs(address);
          assert.ok(inputs);
          return {
            ...inputs,
            ledgerParameters: ledger.LedgerParameters.initialParameters().serialize(),
            zswapChainState: new ledger.ZswapChainState().serialize(),
          };
        },
      },
      prover: {
        // Build the real activation. FakeChain recognizes its proof by this marker.
        async prove(tx, circuits, options) {
          const proven = await d.chain.prover.prove(tx, circuits, options);
          return circuits.includes('activate_initial_passkey')
            ? { ...proven, bytes: ACTIVATION }
            : proven;
        },
      },
    });
    const found = await flow.start();
    assert.ok(found.state === 'deploying' && found.step === 'activate');
    await flow.resume(found);
    assert.deepEqual(d.chain.sent.slice(0, 2), ['deploy', 'activation']);
    assert.equal(d.chain.sent.length, 2 + found.record.plan.updates.length);
    assert.deepEqual([d.authenticator.creates, flow.prompts(), d.asked.length], [1, 1, 1]);
    assert.ok(d.chain.booted);
  },
);

test('a birth that fails after its keys exist disposes the kernel', async (t) => {
  const dispose = t.mock.method(Kernel.prototype, 'dispose');
  const failed = new Error('no initial state');
  const d = device(async () => ({
    ...(await stubAcc()),
    birth: { ...stubModule(), contract: { initialState: () => Promise.reject(failed) } },
  }));
  await assert.rejects(d.page().flow.create(), failed);
  assert.equal(dispose.mock.callCount(), 1);
});

test('the updates line runs from the activation to the end, so it holds the first update wave', () => {
  let clock = 0;
  const lines: StepLine[] = [];
  const timer = stepTimer({ now: () => clock, prompts: () => 0 }, (line) => lines.push(line));
  const status: TransactionStatus = {
    id: 'tx',
    level: 'final',
    block: { height: 1, hash: '00' },
    result: undefined,
  };
  const events: [number, DeployProgress][] = [
    [0, { kind: 'planned', waves: 2 }],
    [5, { kind: 'wave', n: 1, of: 2, status }],
    [10, { kind: 'activated', status }],
    [40, { kind: 'wave', n: 2, of: 2, status }],
    [41, { kind: 'done' }],
  ];
  for (const [seconds, progress] of events) {
    clock = seconds * 1000;
    timer.onProgress(progress);
  }
  assert.deepEqual(
    lines.map(({ step, seconds }) => [step, seconds]),
    [
      ['deploy', 5],
      ['updates', 31],
    ],
  );
});
