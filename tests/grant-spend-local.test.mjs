import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { reconcileGrantWithdrawal, withdrawWithGrant } from '../packages/connect/dist/index.js';
import {
  GrantSpendRefusedError,
  NO_HELD_COIN,
  buildAccCall,
  readGrant,
} from '../packages/core/dist/chain.js';
import {
  CallFailedError,
  UpstreamError,
  be32,
  bigEndian,
  createSoftwareKeyProvider,
  encodePaymentAddress,
  grantChallenge,
  grantScopeArguments,
  randomJubjubScalar,
} from '../packages/core/dist/index.js';
import { issueGrant } from '../packages/owner/dist/index.js';
import {
  NETWORK_ID,
  birth,
  fundNight,
  indexed,
  localSkip,
  openLocal,
  ownerGrants,
} from './local-node.mjs';

const NIGHT = new Uint8Array(32);
const CIRCUIT = 'withdraw_unshielded_with_grant_jubjub';
const ZERO = new Uint8Array(32);
const random = (/** @type {number} */ n) => new Uint8Array(randomBytes(n));
const seconds = (/** @type {number} */ ms) => Math.round(ms / 100) / 10;

test(
  'a dApp withdraws under its JubJub grant key with the owner closed, and the caps, the expiry and the revoke hold',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 3_600_000 },
  async (t) => {
    UpstreamError.keepCauses(true);
    const local = await openLocal();
    /** @type {string[]} */
    const log = [];
    const note = (/** @type {string} */ line) => {
      log.push(line);
      t.diagnostic(line);
    };
    let proveMs = 0;
    const prover = {
      /** @type {typeof local.prover.prove} */
      prove: async (tx, ids, options) => {
        const started = Date.now();
        const proven = await local.prover.prove(tx, ids, options);
        proveMs = Date.now() - started;
        return proven;
      },
    };
    const lastFee = () => {
      const f = local.fees.at(-1) ?? assert.fail('no fee');
      return `fee ${f.fee}, sponsor paid ${f.paid}`;
    };

    let started = Date.now();
    const account = await birth(local);
    const { address } = account;
    note(`birth ${seconds(Date.now() - started)} s, account ${address}`);

    await fundNight(local, address, 1000n);

    // The dApp makes its key and the scope it asks for. Passport issues it with one tap.
    const secretKey = be32(randomJubjubScalar(random));
    const key = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey });
    const publicKey = await key.publicKey();
    const blockTime = async () =>
      Math.floor(((await local.indexer.latestBlockTime()) ?? assert.fail('no block')) / 1000);
    /** @param {number | null} expiresAt @returns {import('../packages/protocol/dist/index.js').GrantScope} */
    const scopeOf = (expiresAt) => ({
      operations: ['withdraw_unshielded'],
      read: false,
      bounds: {
        color: '00'.repeat(32),
        perCallCap: 100n,
        cap: 150n,
        maxCoinValue: 100n,
        expiresAt,
        recipient: null,
        caller: null,
      },
    });

    /** Passport open: the owner's passkey signs. */
    const owner = () => ownerGrants(local, account).input;
    /**
     * The ceremony's answer to the dApp: plain data.
     * @returns {Promise<import('../packages/core/dist/chain.js').HeldGrant>}
     */
    const issue = async (/** @type {string} */ origin, /** @type {number | null} */ expiresAt) => {
      const scope = scopeOf(expiresAt);
      const at = Date.now();
      const issued = await issueGrant(owner(), {
        origin,
        grantee: { scheme: 'jubjub', publicKey },
        scope,
      });
      note(`issue ${origin}: ${seconds(Date.now() - at)} s, ${lastFee()}`);
      return {
        address,
        grantId: issued.grantId,
        originHash: issued.originHash,
        slot: issued.slot,
        opening: {
          salt: issued.salt,
          scope: grantScopeArguments(scope, { rpIdHash: ZERO, readPkHash: ZERO }),
          spent: 0n,
        },
      };
    };

    const expiresAt = (await blockTime()) + 600;
    let grant = await issue('https://dapp.example', expiresAt);
    // Passport closes: no owner object is used from here to the revoke.
    account.kernel.dispose();

    /** @param {import('../packages/core/dist/chain.js').HeldGrant} g */
    const dapp = (g) => ({
      artifact: local.artifact,
      contract: local.acc.Contract,
      ledger: local.acc.ledger,
      indexer: local.indexer,
      networkId: NETWORK_ID,
      ttlSeconds: 1200,
      key,
      grant: g,
      prover,
      sender: local.sender,
      onSending: async (/** @type {typeof grant} */ sending) => {
        assert.ok(sending.withdrawal?.attempts.length);
      },
      timeoutMs: 300_000,
    });
    const bytes = random(32);
    const recipient = encodePaymentAddress({ kind: 'unshielded', address: bytes }, NETWORK_ID);
    const refusal = async (/** @type {Promise<unknown>} */ p) =>
      p.then(
        () => assert.fail('the spend was not refused'),
        (/** @type {unknown} */ e) => {
          assert.ok(e instanceof GrantSpendRefusedError, String(e));
          return e.reason;
        },
      );

    await t.test('the dApp withdraws within the cap, and the sponsor pays', async () => {
      const at = Date.now();
      const done = await withdrawWithGrant(dapp(grant), { color: NIGHT, amount: 100n, recipient });
      note(
        `spend 100: final in ${seconds(Date.now() - at)} s, prove ${seconds(proveMs)} s, ${lastFee()}, block ${done.status.block.height}`,
      );
      assert.equal(done.status.result, 'succeeded');
      assert.equal(done.grant.opening.spent, 100n);
      const outputs = (await local.indexer.unshieldedOutputs(done.status.id)) ?? [];
      assert.ok(
        outputs.some(
          (o) => o.owner === recipient && o.value === 100n && o.color === '00'.repeat(32),
        ),
      );
      await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 900n);
      grant = done.grant;
    });

    await t.test(
      'a reload during a spend keeps the total that the dApp stored before the send',
      async () => {
        /** @type {typeof grant | undefined} */
        let stored;
        const save = async (/** @type {typeof grant} */ g) => {
          stored = structuredClone(g);
        };
        // The page reloads after the send, so the result never reaches the store.
        const first = await withdrawWithGrant(
          { ...dapp(grant), onSending: save },
          { color: NIGHT, amount: 10n, recipient },
        );
        const loaded = stored ?? assert.fail('no saved withdrawal');
        assert.deepEqual([loaded.opening.spent, loaded.pending], [100n, [110n]]);
        assert.equal(loaded.withdrawal?.id, first.id);
        assert.equal(loaded.withdrawal?.attempts[0]?.id, first.status.id);
        const retry = { color: NIGHT, amount: 10n, recipient };
        assert.equal(await refusal(withdrawWithGrant(dapp(loaded), retry)), 'pending');
        const recovered = await reconcileGrantWithdrawal(local.indexer, loaded);
        assert.equal(recovered.outcome, 'sent');
        assert.equal(recovered.grant.opening.spent, 110n);
        const at = Date.now();
        const done = await withdrawWithGrant(dapp(recovered.grant), {
          color: NIGHT,
          amount: 10n,
          recipient,
        });
        note(
          `spend 10 after a reload: final in ${seconds(Date.now() - at)} s, prove ${seconds(proveMs)} s, ${lastFee()}`,
        );
        assert.deepEqual([done.grant.opening.spent, done.grant.pending], [120n, []]);
        await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 880n);
        grant = done.grant;
      },
    );

    /**
     * The circuit with no SDK check: what the account itself answers, from the local run.
     * @param {typeof grant} g @param {bigint} amount
     */
    const direct = async (g, amount) => {
      const inputs = (await local.indexer.callInputs(address)) ?? assert.fail();
      const read =
        (await readGrant({ module: local.acc, indexer: local.indexer, address }, g.grantId)) ??
        assert.fail();
      const challenge = grantChallenge(
        'withdraw_unshielded',
        { color: NIGHT, amount, recipient: bytes },
        {
          address,
          publicKey,
          grantId: g.grantId,
          issuedAt: read.record.issued_at,
          nonce: read.record.nonce,
        },
      );
      const auth = await key.sign(challenge);
      assert.equal(auth.scheme, 'jubjub');
      const point = (/** @type {Uint8Array} */ b) => ({
        x: bigEndian(b.subarray(0, 32)),
        y: bigEndian(b.subarray(32)),
      });
      const [, , , , , kind, pinned, max] = g.opening.scope;
      return buildAccCall({
        artifact: local.artifact,
        contract: local.acc.Contract,
        witnesses: NO_HELD_COIN,
        state: inputs.state,
        ledgerParameters: inputs.ledgerParameters,
        zswapChainState: inputs.zswapChainState,
        circuit: CIRCUIT,
        args: [
          NIGHT,
          amount,
          { bytes },
          point(publicKey),
          g.originHash,
          BigInt(g.slot),
          g.opening.salt,
          kind,
          pinned,
          max,
          g.opening.spent,
          point(auth.commitment),
          bigEndian(auth.response),
          auth.grindNonce,
        ],
        coinPublicKey: '00'.repeat(32),
        encryptionPublicKey: '00'.repeat(32),
        networkId: NETWORK_ID,
        ttlSeconds: 1200,
      });
    };
    const contractRefusal = async (/** @type {Promise<unknown>} */ p) =>
      p.then(
        () => 'accepted',
        (/** @type {unknown} */ e) => {
          assert.ok(e instanceof UpstreamError, String(e));
          const cause = UpstreamError.causeOf(e);
          return String(cause instanceof Error ? cause.message : cause);
        },
      );

    await t.test('over the per-call cap: the SDK and the contract refuse', async () => {
      const spend = { color: NIGHT, amount: 101n, recipient };
      assert.equal(await refusal(withdrawWithGrant(dapp(grant), spend)), 'per-call-cap');
      const answer = await contractRefusal(direct(grant, 101n));
      note(`contract, 101: ${answer}`);
      assert.match(answer, /amount above per-call cap/);
    });

    await t.test('over the lifetime cap: the SDK and the contract refuse', async () => {
      const spend = { color: NIGHT, amount: 60n, recipient };
      assert.equal(await refusal(withdrawWithGrant(dapp(grant), spend)), 'cap');
      const answer = await contractRefusal(direct(grant, 60n));
      note(`contract, 120 + 60: ${answer}`);
      assert.match(answer, /cumulative cap exceeded/);
      // A grantee that lies about its spent total cannot open the record, so the cap holds.
      const lie = { ...grant, opening: { ...grant.opening, spent: 0n } };
      const lied = await contractRefusal(direct(lie, 60n));
      note(`contract, 60 with a spent total of 0: ${lied}`);
      assert.match(lied, /spent opening mismatch/);
    });

    await t.test('a lost spent total opens nothing', async () => {
      const lost = { ...grant, opening: { ...grant.opening, spent: 0n } };
      const spend = { color: NIGHT, amount: 10n, recipient };
      assert.equal(await refusal(withdrawWithGrant(dapp(lost), spend)), 'opening');
    });

    // Built and proved while the grant is live, sent after it ends.
    const early = async (/** @type {typeof grant} */ g, /** @type {bigint} */ amount) => {
      const built = await direct(g, amount);
      return prover.prove({ stage: 'unproven', bytes: built.bytes }, [CIRCUIT]);
    };
    const snapshot = async (/** @type {Uint8Array} */ grantId) => {
      const read =
        (await readGrant({ module: local.acc, indexer: local.indexer, address }, grantId)) ??
        assert.fail();
      const inputs = (await local.indexer.callInputs(address)) ?? assert.fail();
      return {
        balance: local.stateOf(inputs.state.bytes).unshielded_balances.lookup(NIGHT),
        nonce: read.record.nonce,
        spent: Buffer.from(read.record.spent_commit).toString('hex'),
      };
    };
    /**
     * The node must fail the call, and the account must not change.
     * @param {import('../packages/core/dist/index.js').ProvenTransaction} proven
     * @param {Uint8Array} grantId
     */
    const sendLate = async (proven, grantId) => {
      const before = await snapshot(grantId);
      let builds = 0;
      const error = await local.sender
        .send(
          async () => {
            if (builds++ > 0) throw new Error('the node asked for a new proof');
            return proven;
          },
          { account: address, until: 'final', timeoutMs: 300_000 },
        )
        .then(
          () => assert.fail('the late spend succeeded'),
          (/** @type {unknown} */ e) => e,
        );
      assert.ok(error instanceof CallFailedError, String(error));
      assert.deepEqual(await snapshot(grantId), before);
      return `${error.name}: ${error.message}, ${lastFee()}`;
    };
    await t.test(
      'after revoke_grant, the next read shows revoked and a spend is refused',
      async () => {
        const other = await issue('https://other.example', null);
        const proven = await early(other, 10n);
        const at = Date.now();
        const revoke = await owner().sender.send(
          async (o) => {
            const built = await owner().build(
              { circuit: 'revoke_grant', grantId: other.grantId },
              o,
            );
            return local.prover.prove(built.transaction, [built.circuit], o);
          },
          { account: address, until: 'final', timeoutMs: 300_000 },
        );
        const final = Date.now();
        note(
          `revoke: final in ${seconds(final - at)} s, ${lastFee()}, block ${revoke.block.height}`,
        );
        let status;
        while (
          (status = (
            await readGrant({ module: local.acc, indexer: local.indexer, address }, other.grantId)
          )?.status) !== 'revoked'
        ) {
          await sleep(250);
        }
        note(
          `revoke: the grantee's read shows ${status} ${seconds(Date.now() - final)} s after final`,
        );
        const spend = { color: NIGHT, amount: 10n, recipient };
        assert.equal(await refusal(withdrawWithGrant(dapp(other), spend)), 'revoked');
        const answer = await contractRefusal(direct(other, 10n));
        note(`contract, revoked: ${answer}`);
        assert.match(answer, /grant revoked/);
        note(`node, a spend proved before the revoke: ${await sendLate(proven, other.grantId)}`);
      },
    );

    // Nothing changes the account between this proof and its send, so only the time can refuse it.
    assert.ok((await blockTime()) < expiresAt - 60, 'the steps before the expiry took too long');
    const beforeExpiry = await early(grant, 10n);

    await t.test('after the expiry: the SDK and the node refuse', async () => {
      while ((await blockTime()) < expiresAt + 6) await sleep(5_000);
      const spend = { color: NIGHT, amount: 10n, recipient };
      assert.equal(await refusal(withdrawWithGrant(dapp(grant), spend)), 'expired');
      const local_ = await contractRefusal(direct(grant, 10n));
      note(`local circuit run after the expiry: ${local_}`);
      note(
        `node, a spend proved before the expiry: ${await sendLate(beforeExpiry, grant.grantId)}`,
      );
    });

    note(`fees: ${local.fees.map((f) => `${f.fee}/${f.paid}`).join(' ')}`);
    for (const line of log) console.log(`# ${line}`);
  },
);
