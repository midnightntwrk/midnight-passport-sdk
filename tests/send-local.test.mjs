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
  receiveCoins,
  requireDeposited,
} from '../packages/core/dist/chain.js';
import {
  encodePaymentAddress,
  fromHex,
  loadCoinStore,
  openInboxEntry,
  p256AuthArgument,
  saveCoinStore,
  webauthnPolicy,
} from '../packages/core/dist/index.js';
import { liveUseCounter } from '../packages/owner/dist/index.js';
import { NETWORK_ID, birth, fund, indexed, localSkip, openLocal } from './local-node.mjs';

/**
 * @typedef {import('../packages/core/dist/index.js').CallOptions} CallOptions
 * @typedef {import('../packages/core/dist/chain.js').Deposit} Deposit
 */

// The software key of `birth` signs for this origin.
const ORIGIN = 'http://localhost:5173';
const POLICY = webauthnPolicy('localhost', ORIGIN);
const NIGHT = new Uint8Array(32);
const SHIELDED_COLOR = process.env.MN_LOCAL_SHIELDED_COLOR;

test(
  'a p256 account pays wallet addresses on the local node',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const account = await birth(local);
    const { address } = account;
    const publicKey = await account.key.publicKey();
    const tally = { prompts: 0, proofs: 0 };
    const store = nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-send-')) }).store;
    const scope = { network: NETWORK_ID, address };
    const ledger = local.acc.ledger;
    const common = {
      artifact: local.artifact,
      contract: local.acc.Contract,
      ledger,
      indexer: local.indexer,
      address,
      networkId: NETWORK_ID,
      ttlSeconds: 600,
    };
    /** @param {CallOptions} options */
    const accountLedger = async (options) => {
      const inputs = await local.indexer.callInputs(address, options);
      assert.ok(inputs);
      return readAccountLedger(inputs.state.bytes, ledger);
    };
    const coins = await loadCoinStore(store, scope);
    const payments = createPayments({
      local: store,
      scope,
      store: coins,
      build: (call, options) =>
        buildOwnerCall(
          {
            ...common,
            options,
            signer: {
              arm: 'p256',
              publicKey,
              async authorize(challenge, state) {
                const useCounter = liveUseCounter(
                  local.acc,
                  { address, publicKey, policy: POLICY },
                  state,
                );
                assert.ok(useCounter !== undefined);
                tally.prompts++;
                const assertion = await account.key.sign(challenge);
                assert.ok(assertion.scheme === 'p256');
                return p256AuthArgument(assertion, {
                  challenge,
                  publicKey,
                  policy: POLICY,
                  originLength: ORIGIN.length,
                  useCounter,
                });
              },
            },
          },
          call,
        ),
      account: accountLedger,
      prover: {
        prove: (tx, ids, options) => {
          tally.proofs++;
          return local.prover.prove(tx, ids, options);
        },
      },
      sender: local.sender,
      indexer: local.indexer,
      timeoutMs: 300_000,
      ttlMs: 600_000,
    });
    /** @param {Deposit} deposit */
    const deposited = async (deposit) => {
      const built = await buildDeposit({
        ...common,
        deposit,
        coinPublicKey: '00'.repeat(32),
        encryptionPublicKey: '00'.repeat(32),
      });
      const circuit = deposit.kind === 'shielded' ? 'deposit_shielded' : 'deposit_unshielded';
      const status = await fund(local, await local.prover.prove(built.transaction, [circuit]));
      requireDeposited(status);
      return status;
    };
    /**
     * @template A
     * @param {string} name
     * @param {() => Promise<A>} run
     */
    const measured = async (name, run) => {
      const { prompts, proofs } = tally;
      const started = Date.now();
      const result = await run();
      const seconds = Math.round((Date.now() - started) / 1000);
      t.diagnostic(
        `${name}: ${tally.prompts - prompts} prompts, ${tally.proofs - proofs} proofs, ${seconds} s`,
      );
      return { result, prompts: tally.prompts - prompts };
    };

    await t.test('an unshielded send lowers the public balance by the amount', async () => {
      await deposited({ kind: 'unshielded', color: NIGHT, amount: 1000n });
      await indexed(local, address, (s) => s.unshielded_balances.member(NIGHT));
      const to = encodePaymentAddress(
        { kind: 'unshielded', address: new Uint8Array(randomBytes(32)) },
        NETWORK_ID,
      );
      const { prompts } = await measured('unshielded', () =>
        payments.pay({ kind: 'unshielded', color: NIGHT, amount: 60n, to }),
      );
      assert.equal(prompts, 1);
      await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 940n);
    });

    await t.test(
      'a shielded send of part of a coin holds the change and appends it; the change pays again',
      { skip: !SHIELDED_COLOR && 'set MN_LOCAL_SHIELDED_COLOR to a token that the funder gives' },
      async () => {
        const color = fromHex(SHIELDED_COLOR ?? '');
        assert.ok(color);
        const landed = await deposited({ kind: 'shielded', color, value: 1000n });
        const key = account.kernel.inboxKey(account.viewing);
        let from = 0n;
        for (const end = Date.now() + 120_000; coins.total(color) < 1000n; await sleep(500)) {
          assert.ok(Date.now() < end, 'the deposit never reached the coin store');
          const input = { address, seen: landed.block, ledger, indexer: local.indexer, key };
          from = (await receiveCoins({ ...input, store: coins, from })) ?? from;
        }
        await saveCoinStore(store, scope, coins);
        const wallet = local.ledger.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
        const recipient = {
          kind: /** @type {const} */ ('shielded'),
          coinPublicKey: fromHex(wallet.coinPublicKey) ?? assert.fail(),
          encryptionPublicKey: fromHex(wallet.encryptionPublicKey) ?? assert.fail(),
        };
        const to = encodePaymentAddress(recipient, NETWORK_ID);
        const before = (await accountLedger({})).inbox_count;
        const first = await measured('shielded with change', () =>
          payments.pay({ kind: 'shielded', color, amount: 300n, to }),
        );
        assert.deepEqual([first.result.changeEntry, first.prompts], ['appended', 2]);
        const change = (await loadCoinStore(store, scope)).select(color, 700n);
        assert.equal(change?.value, 700n);
        const after = await accountLedger({});
        assert.equal(after.inbox_count, before + 1n);
        assert.equal((await openInboxEntry(after.inbox.lookup(before), key))?.value, 700n);
        const second = await measured('whole coin', () =>
          payments.pay({ kind: 'shielded', color, amount: 700n, to }),
        );
        assert.deepEqual([second.result.changeEntry, second.prompts], ['none', 1]);
      },
    );
  },
);
