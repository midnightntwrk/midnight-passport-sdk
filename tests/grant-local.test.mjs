import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodePlatform } from '../packages/adapter-nodejs/dist/index.js';
import { listGrants, readGrant } from '../packages/core/dist/chain.js';
import { toHex } from '../packages/core/dist/index.js';
import { issueGrant } from '../packages/owner/dist/index.js';
import { birth, granteePasskey, localSkip, openLocal, ownerGrants } from './local-node.mjs';

test(
  'the owner issues a grant on the local node, a second grant for the origin replaces it, and any client lists both from the chain',
  { skip: localSkip(), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const account = await birth(local);
    const { address, site, authenticator } = account;
    const { input, rpIdHash } = ownerGrants(local, account);
    const { module } = input;
    const scope = /** @type {const} */ ({
      operations: ['withdraw_unshielded'],
      read: false,
      bounds: {
        color: '00'.repeat(32),
        perCallCap: 100n,
        cap: 1000n,
        maxCoinValue: 100n,
        expiresAt: null,
        recipient: null,
        caller: null,
      },
    });
    const stateBytes = async () => (await local.indexer.callInputs(address))?.state.bytes.length;
    const sizes = [await stateBytes()];
    const live = async (/** @type {Uint8Array} */ id) =>
      (await readGrant({ module, indexer: local.indexer, address }, id))?.status === 'live';

    const prompts = authenticator.prompts;
    let started = Date.now();
    const first = await issueGrant(input, {
      origin: site.origin,
      grantee: { ...granteePasskey(), rpIdHash },
      scope,
    });
    t.diagnostic(
      `issue: ${Math.round((Date.now() - started) / 1000)} s, block ${String(first.status.block?.height)}`,
    );
    assert.deepEqual(
      [first.record.active, first.record.scope.op_withdraw_unshielded],
      [true, true],
    );
    assert.deepEqual([first.record.scope.per_call_cap, first.record.scope.cap], [100n, 1000n]);
    assert.deepEqual(first.revoked, []);
    sizes.push(await stateBytes());

    started = Date.now();
    const second = await issueGrant(input, {
      origin: site.origin,
      grantee: { ...granteePasskey(), rpIdHash },
      scope,
    });
    t.diagnostic(`replace: ${Math.round((Date.now() - started) / 1000)} s`);
    assert.deepEqual(second.revoked.map(toHex), [toHex(first.grantId)]);
    assert.deepEqual([await live(first.grantId), await live(second.grantId)], [false, true]);
    sizes.push(await stateBytes());

    /** @param {readonly import('../packages/core/dist/chain.js').ListedGrant[]} listed */
    const view = (listed) =>
      listed.map((g) => [toHex(g.grantId), g.status, g.record.issued_at, g.record.nonce]);
    const listed = await listGrants({ module, indexer: local.indexer, address });
    const fresh = await openLocal();
    started = Date.now();
    const again = await listGrants({ module: fresh.acc, indexer: fresh.indexer, address });
    t.diagnostic(`fresh list: ${String(Date.now() - started)} ms`);
    t.diagnostic(`state bytes: ${sizes.join(', ')} (born, first, second)`);
    assert.deepEqual(view(again), view(listed));
    assert.deepEqual(
      again.map((g) => [toHex(g.grantId), g.status]).sort(),
      [
        [toHex(first.grantId), 'revoked'],
        [toHex(second.grantId), 'live'],
      ].sort(),
    );

    // Another device has no origin index, so it refuses before any prompt.
    const wiped = nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-wiped-')) }).store;
    await assert.rejects(
      issueGrant(
        { ...input, local: wiped },
        {
          origin: site.origin,
          grantee: { ...granteePasskey(), rpIdHash },
          scope,
        },
      ),
      RangeError,
    );
    assert.equal(authenticator.prompts - prompts, 3);
    account.kernel.dispose();
  },
);
