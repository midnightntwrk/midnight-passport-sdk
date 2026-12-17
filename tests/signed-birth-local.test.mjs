import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { armsOf, readDeployedCircuits } from '../packages/contract/dist/index.js';
import {
  buildDeposit,
  buildOwnerCall,
  createPayments,
  readAccountLedger,
  requireDeposited,
} from '../packages/core/dist/chain.js';
import { createCoinStore, encodePaymentAddress } from '../packages/core/dist/index.js';
import { grantSpendCircuits, lookupAccount, passkeySigner } from '../packages/owner/dist/index.js';
import { birth, fund, indexed, localSkip, NETWORK_ID, openLocal } from './local-node.mjs';

const NIGHT = new Uint8Array(32);
const fromHex = (/** @type {string} */ hex) => new Uint8Array(Buffer.from(hex, 'hex'));
const TIMEOUT_MS = 300_000;

test(
  'a mode 1 birth on the local node, then an owner send signed by its passkey',
  // ACC_ARTIFACT_DIR is the signed-bootstrap build.
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 1_800_000 },
  async (t) => {
    const local = await openLocal();
    const { artifact, acc } = local;
    const started = Date.now();
    /** @type {string[]} */
    const steps = [];
    let last = 0;
    const account = await birth(local, (p) => {
      const at = `${Date.now() - started} ms`;
      if (p.kind === 'wave') last = p.status.block.height;
      if (p.kind === 'activated') last = p.status.block.height;
      if (p.kind === 'wave') steps.push(`wave ${p.n}/${p.of}: block ${last}, ${at}`);
      if (p.kind === 'registered') steps.push(`registered: ${at}`);
      if (p.kind === 'activated') steps.push(`activation: block ${last}, ${at}`);
    });
    t.after(() => account.kernel.dispose());
    const { record, plan, address, store, site, deviceKeys, authenticator } = account;
    t.diagnostic(`account ${address}, ${plan.updates.length + 1} waves`);
    for (const line of steps) t.diagnostic(line);
    t.diagnostic(`DUST per payment, specks: ${local.fees.map((f) => f.paid).join('; ')}`);

    // The account address is the passkey's user handle, so a sign-in can find the account.
    assert.deepEqual(authenticator.lastUserId, fromHex(address));
    assert.ok(record.passkey);
    assert.equal(record.deviceKey, undefined);
    assert.equal(deviceKeys.keys.size, 0);

    const born = await indexed(local, address, (_, i) => i.state.block.height >= last);
    const found = await lookupAccount({
      store,
      indexer: local.indexer,
      module: { ledger: local.stateOf, pureCircuits: acc.pureCircuits },
      readFor: () => local.read,
    });
    assert.equal(found.state, 'ready');

    await t.test('holds exactly the birth circuits, and its authority committee', async () => {
      const onChain = await readDeployedCircuits(born.state.bytes);
      const { manifest } = artifact;
      // No birth deploys the legacy activation.
      const birthSet = [
        ...manifest.circuits.shared,
        ...manifest.circuits.p256,
        ...grantSpendCircuits(manifest),
      ].filter((c) => c !== 'activate_initial_device_with_p256');
      assert.deepEqual([...onChain.keys()].sort(), [...new Set(birthSet)].sort());
      assert.deepEqual(armsOf(manifest, onChain).changed, []);
      const { maintenanceAuthority } = local.ledger.ContractState.deserialize(born.state.bytes);
      assert.deepEqual(
        [maintenanceAuthority.threshold, maintenanceAuthority.committee.map((k) => k.value)],
        [1, [record.authority.publicKey]],
      );
    });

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
        local: store,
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
