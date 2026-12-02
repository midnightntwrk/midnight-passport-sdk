import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { nodePlatform } from '../packages/adapter-nodejs/dist/index.js';
import {
  buildDeposit,
  buildOwnerCall,
  createPayments,
  readAccountLedger,
  requireDeposited,
} from '../packages/core/dist/chain.js';
import { createCoinStore, encodePaymentAddress } from '../packages/core/dist/index.js';
import {
  createWavePrice,
  Kernel,
  lookupAccount,
  passkeySigner,
  planBirth,
  prepareSignedBirth,
  registerPasskey,
  runBirth,
  signedActivationCall,
} from '../packages/owner/dist/index.js';
import { memoryDeviceKeys } from '../packages/owner/dist-test/fake-chain.js';
import { fakeAuthenticator, site as fakeSite } from '../packages/owner/dist-test/fake-webauthn.js';
import { fund, indexed, localSkip, NETWORK_ID, openLocal } from './local-node.mjs';

const NIGHT = new Uint8Array(32);
const fromHex = (/** @type {string} */ hex) => new Uint8Array(Buffer.from(hex, 'hex'));
const TIMEOUT_MS = 300_000;
const NO_COIN = {
  held_coin: () => {
    throw new Error('This call reads no coin.');
  },
};

/** The hash of block 0, which the boot of a mode 1 account commits to. */
async function genesisHash() {
  const answer = await fetch(process.env.MN_LOCAL_NODE_URL ?? '', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'chain_getBlockHash', params: [0] }),
  });
  const { result } = /** @type {{ result: string }} */ (await answer.json());
  return fromHex(result.replace(/^0x/, ''));
}

test(
  'a mode 1 birth on the local node, then an owner send signed by its passkey',
  // ACC_ARTIFACT_DIR is the signed-bootstrap build.
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 1_800_000 },
  async (t) => {
    const local = await openLocal();
    const { ledger, artifact, acc, verifierKey } = local;
    const { manifest } = artifact;
    const { authenticator, webauthn } = fakeAuthenticator(randomBytes(32));
    authenticator.prfAtCreate = true;
    const platform = {
      ...nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-signed-')) }),
      webauthn,
    };
    const { store } = platform;
    const deviceKeys = memoryDeviceKeys();
    const site = {
      platform,
      rpId: fakeSite.rpId,
      origin: fakeSite.origin,
      originLength: manifest.originLength,
      rpName: 'Passport',
      user: { name: 'local', displayName: 'Local' },
    };

    const params = await local.indexer.ledgerParameters();
    const keys = new Map();
    for (const circuit of [...manifest.circuits.shared, ...manifest.circuits.p256]) {
      keys.set(circuit, await verifierKey(circuit));
    }
    const price = createWavePrice(ledger, {
      ledgerParameters: params.bytes,
      networkId: NETWORK_ID,
      verifierKeys: keys,
    });
    const plan = planBirth({ manifest, arm: 'p256', price, mode: 1 });
    const kernel = new Kernel();
    t.after(() => kernel.dispose());
    const born = await prepareSignedBirth({
      ledger,
      kernel,
      module: { contract: new acc.Contract(NO_COIN), pureCircuits: acc.pureCircuits },
      plan,
      verifierKey,
      networkId: NETWORK_ID,
      network: { genesisHash: await genesisHash() },
      allowUnregistered: true,
      site,
      deviceKeys,
      randomBytes: (n) => randomBytes(n),
    });
    const { address } = born.record;

    const started = Date.now();
    /** @type {string[]} */
    const steps = [];
    let last = 0;
    const record = await runBirth(born.record, {
      ledger,
      store,
      sender: local.sender,
      prover: local.prover,
      indexer: local.indexer,
      authority: born.authority,
      booted: (bytes) => local.stateOf(bytes).booted,
      activate: signedActivationCall({
        artifact,
        contract: acc.Contract,
        networkId: NETWORK_ID,
        circuits: acc.pureCircuits,
        temporary: born.temporary,
        site,
      }),
      register: async (start) =>
        (
          await registerPasskey({
            record: start,
            circuits: acc.pureCircuits,
            store,
            deviceKeys,
            site,
          })
        ).record,
      deviceKeys,
      verifierKey,
      timeoutMs: TIMEOUT_MS,
      sleep,
      onProgress: (p) => {
        const at = `${Date.now() - started} ms`;
        if (p.kind === 'wave') last = p.status.block.height;
        if (p.kind === 'activated') last = p.status.block.height;
        if (p.kind === 'wave') steps.push(`wave ${p.n}/${p.of}: block ${last}, ${at}`);
        if (p.kind === 'registered') steps.push(`registered: ${at}`);
        if (p.kind === 'activated') steps.push(`activation: block ${last}, ${at}`);
      },
    });
    born.authority.dispose();
    born.temporary.dispose();
    t.diagnostic(`account ${address}, ${plan.updates.length + 1} waves`);
    for (const line of steps) t.diagnostic(line);
    t.diagnostic(`DUST per payment, specks: ${local.fees.map((f) => f.paid).join('; ')}`);

    // The account address is the passkey's user handle, so a sign-in can find the account.
    assert.deepEqual(authenticator.lastUserId, fromHex(address));
    assert.ok(record.passkey);
    assert.equal(record.deviceKey, undefined);
    assert.equal(deviceKeys.keys.size, 0);

    await indexed(local, address, (_, i) => i.state.block.height >= last);
    const found = await lookupAccount({
      store,
      indexer: local.indexer,
      module: { ledger: local.stateOf, pureCircuits: acc.pureCircuits },
      readFor: () => local.read,
    });
    assert.equal(found.state, 'ready');

    await t.test('an owner send signed by the passkey lowers the public balance', async () => {
      const common = {
        artifact,
        contract: acc.Contract,
        ledger: acc.ledger,
        indexer: local.indexer,
        address,
        networkId: NETWORK_ID,
        ttlSeconds: 600,
      };
      const built = await buildDeposit({
        ...common,
        deposit: { kind: 'unshielded', color: NIGHT, amount: 1000n },
        coinPublicKey: '00'.repeat(32),
        encryptionPublicKey: '00'.repeat(32),
      });
      requireDeposited(
        await fund(local, await local.prover.prove(built.transaction, ['deposit_unshielded'])),
      );
      await indexed(local, address, (s) => s.unshielded_balances.member(NIGHT));

      const passkey = record.passkey ?? assert.fail('no passkey');
      const signer = passkeySigner({
        ...site,
        credentialId: fromHex(passkey.credentialId),
        publicKey: fromHex(passkey.publicKey),
        module: acc,
      });
      const payments = createPayments({
        local: nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-signed-')) }).store,
        scope: { network: NETWORK_ID, address },
        store: createCoinStore(),
        build: (call, options) => buildOwnerCall({ ...common, options, signer }, call),
        account: async (options) => {
          const inputs = await local.indexer.callInputs(address, options);
          return readAccountLedger((inputs ?? assert.fail('no account')).state.bytes, acc.ledger);
        },
        prover: local.prover,
        sender: local.sender,
        indexer: local.indexer,
        timeoutMs: TIMEOUT_MS,
        ttlMs: 600_000,
      });
      const prompts = authenticator.prompts;
      const to = encodePaymentAddress(
        { kind: 'unshielded', address: new Uint8Array(randomBytes(32)) },
        NETWORK_ID,
      );
      await payments.pay({ kind: 'unshielded', color: NIGHT, amount: 60n, to });
      assert.equal(authenticator.prompts - prompts, 1);
      await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 940n);
    });
  },
);
