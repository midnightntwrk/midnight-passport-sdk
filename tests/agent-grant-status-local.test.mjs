import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkHeldGrant } from '../packages/agent/dist/index.js';
import {
  be32,
  createSoftwareKeyProvider,
  grantScopeArguments,
  randomJubjubScalar,
} from '../packages/core/dist/index.js';
import { issueGrant } from '../packages/owner/dist/index.js';
import { birth, fundNight, localSkip, openLocal, ownerGrants } from './local-node.mjs';

const ZERO = new Uint8Array(32);
const random = (/** @type {number} */ n) => new Uint8Array(randomBytes(n));
const seconds = (/** @type {number} */ ms) => Math.round(ms / 100) / 10;

/** The node's own best and finalized heights, apart from the indexer. */
async function nodeHeights() {
  const rpc = async (/** @type {string} */ method, /** @type {unknown[]} */ params = []) => {
    const answer = await fetch(process.env.MN_LOCAL_NODE_URL ?? '', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    });
    return /** @type {{ result: unknown }} */ (await answer.json()).result;
  };
  const height = async (/** @type {unknown[]} */ params) =>
    Number(/** @type {{ number: string }} */ (await rpc('chain_getHeader', params)).number);
  const finalized = /** @type {string} */ (await rpc('chain_getFinalizedHead'));
  return { best: await height([]), finalized: await height([finalized]) };
}

test(
  'the agent grant check says go for a live grant and stop within one block of its revoke',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    let started = Date.now();
    const account = await birth(local);
    const { address } = account;
    t.diagnostic(`birth ${seconds(Date.now() - started)} s, account ${address}`);
    // The check says go only when the account holds the amount.
    await fundNight(local, address, 100n);

    const { input: owner } = ownerGrants(local, account);
    const key = createSoftwareKeyProvider({
      scheme: 'jubjub',
      secretKey: be32(randomJubjubScalar(random)),
    });
    const blockTime = Math.floor(
      ((await local.indexer.latestBlockTime()) ?? assert.fail('no block')) / 1000,
    );
    /** @type {import('../packages/protocol/dist/index.js').GrantScope} */
    const scope = {
      operations: ['withdraw_unshielded'],
      read: false,
      bounds: {
        color: '00'.repeat(32),
        perCallCap: 100n,
        cap: 150n,
        maxCoinValue: 100n,
        expiresAt: blockTime + 3600,
        recipient: null,
        caller: null,
      },
    };
    started = Date.now();
    const issued = await issueGrant(owner, {
      origin: 'https://agent.example',
      grantee: { scheme: 'jubjub', publicKey: await key.publicKey() },
      scope,
    });
    t.diagnostic(`issue ${seconds(Date.now() - started)} s`);
    // The agent's copy of the ceremony answer.
    const grant = {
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

    // Each answer keeps the indexer block that its state read saw.
    let readHeight = 0;
    const indexer = {
      /** @type {typeof local.indexer.callInputs} */
      callInputs: async (a, o) => {
        const inputs = await local.indexer.callInputs(a, o);
        readHeight = inputs?.block.height ?? 0;
        return inputs;
      },
      /** @type {typeof local.indexer.latestBlockTime} */
      latestBlockTime: (o) => local.indexer.latestBlockTime(o),
    };
    const spend = /** @type {const} */ ({
      operation: 'withdraw_unshielded',
      color: ZERO,
      amount: 10n,
      recipient: random(32),
    });
    const ask = async () => {
      const answer = await checkHeldGrant({ ledger: local.acc.ledger, indexer }, grant, spend);
      return { answer, height: readHeight, at: Date.now() };
    };
    const first = await ask();
    assert.equal(first.answer.ok ? 'go' : first.answer.reason, 'go');

    // The agent asks before each signature, so it asks all through the revoke.
    let highestGo = first.height;
    let checks = 0;
    const poll = (async () => {
      const deadline = Date.now() + 900_000;
      while (Date.now() < deadline) {
        const a = await ask();
        checks++;
        if (!a.answer.ok) return a;
        highestGo = Math.max(highestGo, a.height);
        await sleep(250);
      }
      return assert.fail('the check never said stop');
    })();
    const sent = Date.now();
    let proved = 0;
    const revoke = await local.sender.send(
      async (o) => {
        const built = await owner.build({ circuit: 'revoke_grant', grantId: grant.grantId }, o);
        const proven = await local.prover.prove(built.transaction, [built.circuit], o);
        proved = Date.now();
        return proven;
      },
      { account: address, until: 'final', timeoutMs: 300_000 },
    );
    const final = Date.now();
    const stop = await poll;
    const node = await nodeHeights();
    const revokeHeight = revoke.block.height;
    t.diagnostic(
      `revoke: proved in ${seconds(proved - sent)} s, final ${seconds(final - proved)} s later, at block ${revokeHeight}; ` +
        `stop (${stop.answer.ok ? 'go' : stop.answer.reason}) ${seconds(stop.at - sent)} s after send, ` +
        `${seconds(stop.at - final)} s after final, read at block ${stop.height}; ` +
        `node best ${node.best}, finalized ${node.finalized} just after the stop; ` +
        `highest go read at block ${highestGo}; ${checks} checks in ${seconds(stop.at - sent)} s`,
    );
    assert.equal(stop.answer.ok ? 'go' : stop.answer.reason, 'revoked');
    assert.ok(
      stop.height >= revokeHeight && stop.height <= revokeHeight + 1,
      `stop read at ${stop.height}`,
    );
    // No read that already holds the revoke may answer go.
    assert.ok(highestGo < revokeHeight, `go read at ${highestGo}`);
    account.kernel.dispose();
  },
);
