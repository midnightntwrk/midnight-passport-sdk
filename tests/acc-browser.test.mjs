import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appBuild, browserTest, runPage } from './chromium.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = process.env.ACC_ARTIFACT_DIR;

// The page bundles the module and fetches the artifact files under /acc/. No key file is served.
const page = (/** @type {string} */ module) => `
import { browserPlatform } from '@midnight-ntwrk/mn-passport-adapter-browser';
import { loadAccModule, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';

window.result = (async () => {
  await browserPlatform().loadRuntimes();
  const read = async (path) => {
    const response = await fetch('/acc/' + path);
    if (!response.ok) throw new Error(path + ': ' + response.status);
    return new Uint8Array(await response.arrayBuffer());
  };
  const artifact = await openAccArtifact(read);
  const acc = await loadAccModule(artifact, () => import(${JSON.stringify(module)}));
  const { Contract, pureCircuits } = await import(${JSON.stringify(module)});
  const runtime = await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');
  const bytes = (fill, length = 32) => new Uint8Array(length).fill(fill);
  const policy = { rp_id_hash: bytes(2), origin: bytes(0x61, 21) };
  const pk = pureCircuits.compute_public_point_with_p256(7n);
  const { currentContractState } = await new Contract({ held_coin: () => undefined }).initialState(
    runtime.createConstructorContext({}, '00'.repeat(32)),
    pureCircuits.derive_boot_commitment_with_p256(bytes(1), pk, policy),
    bytes(3),
    runtime.ecMulGenerator(5n),
    bytes(4, 64),
    600n,
    0n,
    bytes(0),
  );
  const state = await acc.decodeState(currentContractState.serialize());
  return {
    authNonce: String(state.authNonce),
    devices: state.devices.length,
    vetoWindow: String(state.recovery.vetoWindow),
  };
})();
`;

browserTest(
  'the pinned module loads in headless Chromium and fetches only the manifest',
  async (bin, t) => {
    if (!dir) return t.skip('set ACC_ARTIFACT_DIR to a compiled ACC directory');
    const manifest = await readFile(
      join(root, 'packages/contract/generated/passport-manifest.json'),
    );
    const { value, errors, requests } = await runPage(bin, page(join(dir, 'contract/index.js')), {
      build: {
        ...appBuild,
        alias: {
          ...appBuild.alias,
          '@midnight-ntwrk/mn-passport-contract': join(root, 'packages/contract/dist/index.js'),
        },
      },
      files: { '/acc/passport-manifest.json': new Uint8Array(manifest) },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(value, { authNonce: '0', devices: 0, vetoWindow: '600' });
    assert.deepEqual(
      requests.filter((path) => /\.(verifier|prover|b?zkir)$/.test(path)),
      [],
    );
    assert.deepEqual(
      requests.filter((path) => path.startsWith('/acc/')),
      ['/acc/passport-manifest.json'],
    );
  },
);
