import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { armsOf, readDeployedCircuits } from '../packages/contract/dist/index.js';
import { buildDeposit, requireDeposited } from '../packages/core/dist/chain.js';
import {
  birth,
  call,
  fund,
  indexed,
  localSkip,
  NETWORK_ID,
  openLocal,
  ownerAuth,
} from './local-node.mjs';

const NIGHT = new Uint8Array(32);

test(
  'a p256 birth on the local node',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 1_800_000 },
  async (t) => {
    const local = await openLocal();
    const started = Date.now();
    /** @type {string[]} */
    const waves = [];
    let last = 0;
    const account = await birth(local, (p) => {
      if (p.kind === 'wave' || p.kind === 'activated') {
        const n = p.kind === 'wave' ? `wave ${p.n}/${p.of}` : 'activation';
        last = p.status.block.height;
        waves.push(`${n}: block ${p.status.block.height}, ${Date.now() - started} ms`);
      }
    });
    t.diagnostic(`account ${account.address}, ${account.plan.updates.length + 1} waves`);
    for (const line of waves) t.diagnostic(line);
    const dust = local.fees.map((f) => `${f.paid} paid, ${f.fee} fee`);
    t.diagnostic(`DUST per payment, specks: ${dust.join('; ')}`);

    await t.test('holds exactly the birth circuits, and its authority is live', async () => {
      const inputs = await indexed(local, account.address, (_, i) => i.state.block.height >= last);
      const onChain = await readDeployedCircuits(inputs.state.bytes);
      const { manifest } = local.artifact;
      const birthSet = [...manifest.circuits.shared, ...manifest.circuits.p256];
      assert.deepEqual([...onChain.keys()].sort(), birthSet.sort());
      const report = armsOf(manifest, onChain);
      assert.deepEqual(report.arms, {
        shared: 'complete',
        jubjub: 'absent',
        k256: 'absent',
        p256: 'complete',
      });
      assert.deepEqual(report.changed, []);
      const { maintenanceAuthority } = local.ledger.ContractState.deserialize(inputs.state.bytes);
      assert.deepEqual(
        [maintenanceAuthority.threshold, maintenanceAuthority.committee.map((k) => k.value)],
        [1, [account.record.authority.publicKey]],
      );
    });

    await t.test('an owner withdraw signed by the p256 key lands after a deposit', async () => {
      const built = await buildDeposit({
        artifact: local.artifact,
        contract: local.acc.Contract,
        ledger: local.acc.ledger,
        indexer: local.indexer,
        address: account.address,
        deposit: { kind: 'unshielded', color: NIGHT, amount: 1000n },
        coinPublicKey: '00'.repeat(32),
        encryptionPublicKey: '00'.repeat(32),
        networkId: NETWORK_ID,
        ttlSeconds: 600,
      });
      const proven = await local.prover.prove(built.transaction, ['deposit_unshielded']);
      const deposited = await fund(local, proven);
      requireDeposited(deposited);
      t.diagnostic(`deposit: block ${deposited.block.height}`);
      await indexed(local, account.address, (s) => s.unshielded_balances.member(NIGHT));

      const recipient = randomBytes(32);
      const circuit = 'withdraw_unshielded_with_p256';
      const sent = await call(local, account.address, circuit, async (inputs) => [
        NIGHT,
        60n,
        { bytes: recipient },
        await ownerAuth(local, account, inputs, 'withdraw_unshielded', {
          color: NIGHT,
          amount: 60n,
          recipient,
        }),
      ]);
      assert.equal(sent.status.result, 'succeeded');
      t.diagnostic(
        `${circuit}: block ${sent.status.block.height}, ${sent.ms} ms, proofs ${sent.proofMs.join(', ')} ms, DUST ${local.fees.at(-1)?.paid ?? 0n} paid, ${local.fees.at(-1)?.fee ?? 0n} fee`,
      );
      const after = await indexed(
        local,
        account.address,
        (s) => s.unshielded_balances.lookup(NIGHT) === 940n,
      );
      assert.equal(local.stateOf(after.state.bytes).auth_nonce, 1n);
    });
  },
);
