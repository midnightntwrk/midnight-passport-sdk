import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildOwnerCall } from '../packages/core/dist/chain.js';
import { fromHex, toHex, webauthnPolicy } from '../packages/core/dist/index.js';
import { issueGrant, passkeySigner, readGrant } from '../packages/owner/dist/index.js';
import { NETWORK_ID, birth, localSkip, openLocal } from './local-node.mjs';

/** A grantee passkey on the account's own site. */
function grantee() {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
    format: 'jwk',
  });
  const coordinate = (/** @type {string | undefined} */ c) => Buffer.from(c ?? '', 'base64url');
  return /** @type {const} */ ({
    scheme: 'p256',
    publicKey: new Uint8Array([...coordinate(jwk.x), ...coordinate(jwk.y)]),
  });
}

test(
  'the owner issues a grant on the local node, and a second grant for the origin replaces it',
  { skip: localSkip(), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const account = await birth(local);
    const { address, record, site, store, authenticator } = account;
    const passkey = record.passkey ?? assert.fail('no passkey');
    const signer = passkeySigner({
      ...site,
      credentialId: fromHex(passkey.credentialId) ?? assert.fail(),
      publicKey: fromHex(passkey.publicKey) ?? assert.fail(),
      module: local.acc,
    });
    // The compiled module has the grant circuits; the harness type lists only the birth ones.
    const module = /** @type {import('../packages/owner/dist/index.js').AccGrantModule} */ (
      /** @type {unknown} */ (local.acc)
    );
    /** @type {import('../packages/owner/dist/index.js').GrantsInput} */
    const input = {
      module,
      address,
      local: store,
      indexer: local.indexer,
      build: (call, options) =>
        buildOwnerCall(
          {
            artifact: local.artifact,
            contract: local.acc.Contract,
            ledger: local.acc.ledger,
            indexer: local.indexer,
            address,
            signer,
            networkId: NETWORK_ID,
            ttlSeconds: 600,
            options,
          },
          call,
        ),
      prover: local.prover,
      sender: local.sender,
      originLength: local.artifact.manifest.originLength,
      randomBytes: (n) => new Uint8Array(randomBytes(n)),
      timeoutMs: 300_000,
      sleep,
    };
    const { rpIdHash } = webauthnPolicy(site.rpId, site.origin);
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
    const live = async (/** @type {Uint8Array} */ id) => {
      const inputs = await local.indexer.callInputs(address);
      return (await readGrant(module, inputs?.state.bytes ?? assert.fail(), id))?.live;
    };

    const prompts = authenticator.prompts;
    let started = Date.now();
    const first = await issueGrant(input, {
      origin: site.origin,
      grantee: { ...grantee(), rpIdHash },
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

    started = Date.now();
    const second = await issueGrant(input, {
      origin: site.origin,
      grantee: { ...grantee(), rpIdHash },
      scope,
    });
    t.diagnostic(`replace: ${Math.round((Date.now() - started) / 1000)} s`);
    assert.deepEqual(second.revoked.map(toHex), [toHex(first.grantId)]);
    assert.deepEqual([await live(first.grantId), await live(second.grantId)], [false, true]);
    assert.equal(authenticator.prompts - prompts, 3);
    account.kernel.dispose();
  },
);
