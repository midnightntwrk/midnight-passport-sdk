import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  createWavePrice,
  planBirth,
  type BirthPlanOptions,
  type WavePrice,
} from '@midnight-ntwrk/mn-passport-owner';
import { packWaves } from '../dist/deploy/plan.js';
import { LEDGER_PARAMETERS_HEX } from './fixtures/ledger-parameters.js';

const manifest: BirthPlanOptions['manifest'] = {
  circuits: {
    shared: ['deposit_a', 'deposit_b', 'recover_a'],
    p256: ['activate_p256', 'withdraw_p256', 'grant_p256', 'add_p256', 'remove_p256'],
    jubjub: ['activate_jubjub'],
    k256: ['activate_k256'],
  },
  waveOne: { p256: ['deposit_a', 'activate_p256'], jubjub: [], k256: [] },
};

// Each circuit uses a sixth of a block.
const linear: WavePrice = (_kind, circuits) => circuits.length / 6;

test('a birth plan keeps the manifest wave 1 and packs only the birth set of that arm', () => {
  const plan = planBirth({ manifest, arm: 'p256', price: linear });
  assert.deepEqual(plan.waveOne, ['deposit_a', 'activate_p256']);
  assert.deepEqual(plan.updates, [
    ['deposit_b', 'recover_a', 'withdraw_p256'],
    ['grant_p256', 'add_p256', 'remove_p256'],
  ]);
});

test('a wave 1 or a single circuit over the headroom is refused', () => {
  assert.throws(() => planBirth({ manifest, arm: 'p256', price: (_kind, c) => c.length / 3 }), {
    code: 'WAVE_TOO_LARGE',
  });
  const huge: WavePrice = (_kind, circuits) => (circuits.includes('b') ? 2 : 0.1);
  assert.throws(() => packWaves(['a', 'b'], huge, 0.5), {
    code: 'WAVE_TOO_LARGE',
    circuits: ['b'],
  });
});

const both: BirthPlanOptions['manifest'] = {
  circuits: {
    shared: ['deposit_a'],
    p256: ['activate_initial_device_with_p256', 'activate_initial_passkey', 'withdraw_p256'],
    jubjub: ['activate_initial_device_with_jubjub'],
    k256: [],
  },
  waveOne: {
    p256: ['deposit_a', 'activate_initial_device_with_p256'],
    jubjub: ['activate_initial_device_with_jubjub'],
    k256: [],
  },
};

test('each bootstrap mode activates in wave 1, and no wave holds the activation of the other mode', () => {
  const legacy = planBirth({ manifest: both, arm: 'p256', price: linear });
  assert.deepEqual(legacy, {
    waveOne: ['deposit_a', 'activate_initial_device_with_p256'],
    updates: [['withdraw_p256']],
  });
  const signed = planBirth({ manifest: both, arm: 'p256', price: linear, mode: 1 });
  assert.deepEqual(signed, {
    waveOne: ['deposit_a', 'activate_initial_passkey'],
    updates: [['withdraw_p256']],
  });
  assert.throws(
    () => planBirth({ manifest: both, arm: 'jubjub', price: linear, mode: 1 }),
    RangeError,
  );
});

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

test(
  'at node 2.1.101 parameters, the pinned p256 birth of each mode plans into waves that fit',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const ledger = await import('@midnightntwrk/ledger-v9');
    const artifact = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(await readFile(MANIFEST))
        : new Uint8Array(await readFile(join(dir ?? '', path))),
    );
    const birth = [...artifact.manifest.circuits.shared, ...artifact.manifest.circuits.p256];
    const verifierKeys = new Map<string, Uint8Array>();
    for (const circuit of birth) {
      verifierKeys.set(circuit, await artifact.read(`keys/${circuit}.verifier`));
    }
    const price = createWavePrice(ledger, {
      ledgerParameters: Buffer.from(LEDGER_PARAMETERS_HEX, 'hex'),
      networkId: 'undeployed',
      verifierKeys,
    });
    for (const mode of [0, 1] as const) {
      const plan = planBirth({ manifest: artifact.manifest, arm: 'p256', price, mode });
      assert.ok(price('deploy', plan.waveOne) <= 0.5);
      for (const wave of plan.updates) assert.ok(price('update', wave) <= 0.5);
      const other = mode === 1 ? 'activate_initial_device_with_p256' : 'activate_initial_passkey';
      const own = [...new Set(birth)].filter((c) => c !== other);
      assert.deepEqual([...plan.waveOne, ...plan.updates.flat()].sort(), own.sort());
    }
  },
);
