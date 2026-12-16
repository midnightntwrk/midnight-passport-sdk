import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  deviceChallenge,
  grantCommitments,
  grantScopeArguments,
  toHex,
} from '@midnight-ntwrk/mn-passport-core';
import { listGrants, opensGrant } from '@midnight-ntwrk/mn-passport-core/chain';
import type { GrantScope } from '@midnight-ntwrk/mn-passport-protocol';
import { bornAccount, dir } from './compiled-account.js';

const block = { height: 1, hash: '00'.repeat(32) };
const binding = { rpIdHash: new Uint8Array(32), readPkHash: new Uint8Array(32) };
const scopeOf = (caller: string | null): GrantScope => ({
  operations: ['withdraw_unshielded'],
  read: false,
  bounds: {
    color: '04'.repeat(32),
    perCallCap: 100n,
    cap: 1000n,
    maxCoinValue: 100n,
    expiresAt: null,
    recipient: null,
    caller,
  },
});

test(
  'with the compiled module, the list holds every record since the last revoke of all',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const born = await bornAccount('acc-module-grant-list.js');
    const { compiled, address } = born;
    const list = () => {
      const state = new ContractState();
      state.data = born.state();
      return listGrants({
        module: compiled,
        address,
        indexer: { callInputs: () => assert.fail('a supplied snapshot needs no indexer read') },
        state: { address, bytes: state.serialize(), block },
      });
    };
    assert.deepEqual(await list(), []);

    const issue = async (caller: string | null) => {
      const grantId = new Uint8Array(randomBytes(32));
      const salt = new Uint8Array(randomBytes(32));
      const issued = scopeOf(caller);
      const scope = grantScopeArguments(issued, binding);
      const { scopeDigest } = grantCommitments(salt, issued, binding);
      await born.signed({ circuit: 'issue_grant', grantId, scopeDigest, scope, salt });
      return { grantId, opening: { salt, scope } };
    };
    const a = await issue(null);
    const b = await issue('09'.repeat(32));
    await born.signed({ circuit: 'revoke_grant', grantId: a.grantId });

    const listed = await list();
    const entry = (id: Uint8Array) => listed.find((g) => toHex(g.grantId) === toHex(id));
    const [first, second] = [entry(a.grantId), entry(b.grantId)];
    assert.ok(first && second);
    assert.deepEqual([listed.length, first.status, second.status], [2, 'revoked', 'live']);
    assert.deepEqual(
      [opensGrant(first.record, a.opening), opensGrant(second.record, b.opening)],
      [true, true],
    );
    // A roster entry under the wrong id, or with another caller, must not open.
    const otherCaller = grantScopeArguments(scopeOf('0a'.repeat(32)), binding);
    assert.deepEqual(
      [
        opensGrant(first.record, b.opening),
        opensGrant(second.record, { ...b.opening, scope: otherCaller }),
        opensGrant(second.record, { ...b.opening, scope: a.opening.scope }),
      ],
      [false, false, false],
    );

    const auth = await born.authorize(
      born.signer,
      (authNonce) =>
        deviceChallenge(
          'p256',
          'revoke_all_grants',
          {},
          { address, publicKey: born.signer.publicKey, authNonce },
        ).bytes,
    );
    await born.run(born.noCoin, 'revoke_all_grants_with_p256', [auth]);
    assert.deepEqual(await list(), []);
  },
);
