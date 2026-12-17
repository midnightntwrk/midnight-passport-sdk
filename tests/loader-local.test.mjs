import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createIndexer } from '../packages/adapter-indexer/dist/index.js';
import { nodePlatform } from '../packages/adapter-nodejs/dist/index.js';
import {
  ACC_MODULE_FILE,
  MANIFEST_FILE,
  loadAccModule,
  openAccArtifact,
} from '../packages/contract/dist/index.js';

// `MN_LOCAL_CONTRACT` is an account just after a signed-bootstrap birth, with no owner call yet.
const indexerUrl = process.env.MN_LOCAL_INDEXER_URL ?? '';
const contract = process.env.MN_LOCAL_CONTRACT ?? '';
const dir = process.env.ACC_ARTIFACT_DIR ?? '';
const skip =
  (indexerUrl === '' || contract === '' || dir === '') &&
  'set MN_LOCAL_INDEXER_URL, MN_LOCAL_CONTRACT, and ACC_ARTIFACT_DIR';
const root = fileURLToPath(new URL('..', import.meta.url));

test(
  'local network: the loaded module decodes a born account as the birth set it',
  { skip, timeout: 60_000 },
  async (t) => {
    const manifest = await readFile(
      join(root, 'packages/contract/generated/passport-manifest.json'),
    );
    const artifact = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(manifest)
        : new Uint8Array(await readFile(join(dir, path))),
    );
    // A copy under the root resolves the same compact-runtime as the contract package.
    const cache = join(root, 'node_modules/.cache');
    await mkdir(cache, { recursive: true });
    const copy = await mkdtemp(join(cache, 'acc-module-'));
    t.after(() => rm(copy, { recursive: true, force: true }));
    await writeFile(join(copy, 'index.js'), await artifact.read(ACC_MODULE_FILE));
    const acc = await loadAccModule(
      artifact,
      () => import(pathToFileURL(join(copy, 'index.js')).href),
    );

    // Only `http` is used, so the store folder is never made.
    const { http } = nodePlatform({ storeDir: 'unused' });
    const state = await createIndexer({ indexerUrl, http }).contractState(contract);
    const decoded = await acc.decodeState(state?.bytes ?? assert.fail(`no account ${contract}`));

    assert.equal(decoded.authNonce, 0n);
    assert.equal(decoded.deviceEpoch, 0n);
    assert.equal(decoded.devices.length, 1);
    assert.equal(decoded.grants.size, 0);
    assert.equal(decoded.bootstrapMode, 1);
    assert.ok(decoded.bootstrapNetwork.some((byte) => byte !== 0));
    // A birth sets the identity point and a zero wrap, so it has no recovery key.
    assert.deepEqual(decoded.recovery.publicKey, { x: 0n, y: 1n });
    assert.deepEqual(decoded.recovery.wrap, new Uint8Array(64));
    assert.deepEqual(decoded.recovery.phi, []);
    assert.equal(decoded.recovery.version, 1n);
    assert.equal(decoded.recovery.vetoWindow, 259_200n);
    assert.equal(decoded.recovery.pending, undefined);
  },
);
