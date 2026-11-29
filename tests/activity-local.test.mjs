import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCoinStore, readActivity } from '../packages/core/dist/index.js';
import { buildDeposit, requireDeposited, watchHoldings } from '../packages/core/dist/chain.js';
import { NETWORK_ID, birth, fund, localSkip, openLocal } from './local-node.mjs';

const NIGHT = new Uint8Array(32);

/**
 * Resolves with the first value that `ready` accepts.
 * @template A
 * @param {import('../packages/core/dist/index.js').StateSource<A>} source
 * @param {(value: A) => boolean} ready
 * @returns {Promise<A>}
 */
const until = (source, ready) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no wanted value in 180 s')), 180_000);
    const stop = source.subscribe((value) => {
      if (!ready(value)) return;
      clearTimeout(timer);
      queueMicrotask(() => stop());
      resolve(value);
    });
  });

test(
  'holdings and activity after a birth and two deposits on the local node',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 1_800_000 },
  async () => {
    const local = await openLocal();
    const account = await birth(local);
    /** @param {import('../packages/core/dist/chain.js').Deposit} deposit */
    const pay = async (deposit) => {
      const built = await buildDeposit({
        artifact: local.artifact,
        contract: local.acc.Contract,
        ledger: local.acc.ledger,
        indexer: local.indexer,
        address: account.address,
        deposit,
        coinPublicKey: '00'.repeat(32),
        encryptionPublicKey: '00'.repeat(32),
        networkId: NETWORK_ID,
        ttlSeconds: 600,
      });
      const circuit = deposit.kind === 'shielded' ? 'deposit_shielded' : 'deposit_unshielded';
      requireDeposited(await fund(local, await local.prover.prove(built.transaction, [circuit])));
    };

    const store = createCoinStore();
    const holdings = watchHoldings({
      address: account.address,
      indexer: local.indexer,
      ledger: local.acc.ledger,
      key: account.kernel.inboxKey(account.viewing),
      store,
      // The indexer can lag the node by about 13 s.
      retries: 60,
    });
    const night = (/** @type {import('../packages/core/dist/chain.js').Holdings} */ h) =>
      h.colors.find((c) => c.color === '00'.repeat(32));
    // One subscriber sees both deposits land, with no new read.
    const shown = until(
      holdings,
      (h) => night(h)?.unshielded === 1000n && night(h)?.shielded === 500n,
    );
    await pay({ kind: 'unshielded', color: NIGHT, amount: 1000n });
    await pay({ kind: 'shielded', color: NIGHT, value: 500n });
    await shown;

    const page = await readActivity({ address: account.address, indexer: local.indexer, store });
    assert.deepEqual(
      page.records.map((r) => [r.kind, r.entryPoint, r.amount?.known && r.amount.value]),
      [
        ['deposit', 'deposit_shielded', 500n],
        ['deposit', 'deposit_unshielded', 1000n],
        ['created', undefined, undefined],
      ],
    );
    const fresh = await readActivity({
      address: account.address,
      indexer: local.indexer,
      store: createCoinStore(),
    });
    assert.deepEqual(
      fresh.records.map((r) => r.hash),
      page.records.map((r) => r.hash),
    );
  },
);
