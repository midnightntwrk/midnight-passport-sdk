import { test } from 'node:test';
import assert from 'node:assert/strict';
import { armsOf, readDeployedCircuits } from '../packages/contract/dist/index.js';
import { checkAccCircuits } from '../packages/core/dist/chain.js';
import {
  grantSpendCircuits,
  openAuthority,
  planAddition,
  readCircuitSets,
  runBirth,
  saveRecord,
} from '../packages/owner/dist/index.js';
import { birth, localSkip, openLocal } from './local-node.mjs';

const TIMEOUT_MS = 300_000;
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fromHex = (/** @type {string} */ hex) => new Uint8Array(Buffer.from(hex, 'hex'));

/**
 * @param {import('./local-node.mjs').Local} local
 * @param {string} address
 */
async function stateOf(local, address) {
  const inputs = await local.indexer.callInputs(address);
  return (inputs ?? assert.fail('no account')).state.bytes;
}

test(
  'a birth installs the grant-spend set, and a p256-only account gains it in a later session',
  { skip: localSkip(), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const { ledger, artifact } = local;
    const { manifest } = artifact;
    const set = grantSpendCircuits(manifest);
    const fees = () => local.fees.length;

    await t.test('inside the birth run', async () => {
      const start = Date.now();
      const account = await birth(local);
      t.after(() => account.kernel.dispose());
      t.diagnostic(`birth: ${account.plan.updates.length + 1} waves, ${Date.now() - start} ms`);
      const sets = await readCircuitSets(ledger, manifest, await stateOf(local, account.address));
      assert.deepEqual(sets, {
        arms: { shared: 'complete', p256: 'complete', jubjub: 'partial', k256: 'absent' },
        grantSpend: 'complete',
        canAdd: true,
      });
    });

    await t.test('after the birth, signed by the kept authority', async () => {
      const account = await birth(local, undefined, { grants: false });
      t.after(() => account.kernel.dispose());
      const { address, record, store, site } = account;
      const before = await stateOf(local, address);
      assert.equal((await readCircuitSets(ledger, manifest, before)).grantSpend, 'absent');
      // A grant-key spend is refused before any proof.
      await assert.rejects(checkAccCircuits(artifact, before, set.slice(0, 1)), {
        code: 'CIRCUIT_NOT_DEPLOYED',
        arm: 'jubjub',
      });

      const added = planAddition(record, {
        ledger,
        state: before,
        circuits: set,
        price: account.price,
      });
      await saveRecord(store, added);
      const credentialId = fromHex(record.passkey?.credentialId ?? assert.fail('no passkey'));
      // A later session: the PRF of one sign-in opens the authority wrap in the record.
      const passkey = {
        /** @param {{ first?: Uint8Array }} inputs */
        readPrf: async ({ first }) => {
          const answer = await site.platform.webauthn.get({
            rpId: site.rpId,
            challenge: site.platform.randomBytes(32),
            allowCredentialIds: [credentialId],
            prf: { first: first ?? assert.fail('the authority needs the first input') },
          });
          const out = answer.prf?.first;
          return { ...(out && { first: out }), userVerified: answer.userVerified };
        },
      };
      const prompts = account.authenticator.prompts;
      const authority = await openAuthority(ledger, passkey, added);
      t.after(() => authority.dispose());
      assert.equal(account.authenticator.prompts - prompts, 1);

      /** @type {string[]} */
      const steps = [];
      const started = Date.now();
      const paidBefore = fees();
      const options = {
        ledger,
        store,
        prover: local.prover,
        indexer: local.indexer,
        authority,
        booted: (/** @type {Uint8Array} */ bytes) => local.stateOf(bytes).booted,
        verifierKey: local.verifierKey,
        timeoutMs: TIMEOUT_MS,
        sleep,
        onProgress: (/** @type {import('../packages/owner/dist/index.js').DeployProgress} */ p) => {
          if (p.kind === 'wave') {
            steps.push(
              `update ${p.n}/${p.of}: block ${p.status.block.height}, ${Date.now() - started} ms`,
            );
          }
        },
      };
      // The first run stops once its update is sent, as a closed tab would.
      /** @type {import('../packages/core/dist/index.js').Sender} */
      const stopping = {
        ...local.sender,
        send: async (build, sendOptions) => {
          await local.sender.send(build, sendOptions);
          throw new Error('the tab closed');
        },
      };
      await assert.rejects(runBirth(added, { ...options, sender: stopping }), /the tab closed/);
      const paidOnce = fees() - paidBefore;
      await runBirth(added, { ...options, sender: local.sender });
      assert.equal(fees() - paidBefore, paidOnce);
      for (const line of steps) t.diagnostic(line);
      t.diagnostic(
        `addition: ${paidOnce} transaction(s), ${Date.now() - started} ms, DUST paid (specks): ${local.fees
          .slice(paidBefore)
          .map((f) => f.paid)
          .join('; ')}`,
      );

      const after = await stateOf(local, address);
      await checkAccCircuits(artifact, after, set);
      assert.deepEqual(armsOf(manifest, await readDeployedCircuits(after)).changed, []);
      const sets = await readCircuitSets(ledger, manifest, after);
      assert.deepEqual([sets.grantSpend, sets.canAdd], ['complete', true]);
    });
  },
);
