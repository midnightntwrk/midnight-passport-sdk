import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRequestedGrants, type GrantScope } from '@midnight-ntwrk/mn-passport-protocol';
import {
  grantCallerCommit,
  grantCommitments,
  grantObjectCommit,
  grantScopeArguments,
  grantSpentCommit,
  type GrantScopeArguments,
} from '@midnight-ntwrk/mn-passport-core';
import { hex, loadVectors } from './vectors.js';

const bytesOf = (value: unknown): Uint8Array => {
  assert.ok(value instanceof Uint8Array);
  return value;
};

test('the commitments match the pure circuits of the pinned account', () => {
  const vectors = loadVectors('grant-scope.json');
  assert.equal(vectors.length, 6);
  for (const v of vectors) {
    const grants = readRequestedGrants([v.grant]);
    assert.ok(typeof grants !== 'string', String(v.name));
    const [{ scope } = assert.fail()] = grants;
    const salt = bytesOf(v.salt);
    const binding = { rpIdHash: bytesOf(v.rpIdHash), readPkHash: bytesOf(v.readPkHash) };
    const result = grantCommitments(salt, scope, binding);
    for (const key of [
      'objectCommit',
      'rpCommit',
      'callerCommit',
      'spentCommit',
      'scopeDigest',
    ] as const) {
      assert.equal(hex(result[key]), hex(v[key]), `${String(v.name)}: ${key}`);
    }
    assert.ok(typeof v.spent === 'bigint');
    assert.equal(hex(grantSpentCommit(salt, v.spent)), hex(v.spentCommitAt), String(v.name));
  }
});

const zero = new Uint8Array(32);
const scope: GrantScope = {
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
};

test('the arguments refuse what the account would refuse after the tap', () => {
  const binding = { rpIdHash: zero, readPkHash: zero };
  assert.equal(grantScopeArguments(scope, binding).length, 16);
  assert.throws(
    () =>
      grantScopeArguments(
        { ...scope, bounds: { ...scope.bounds, cap: 0n, perCallCap: 0n } },
        binding,
      ),
    /zero_cap/,
  );
  assert.throws(() => grantScopeArguments({ operations: [], read: true }, binding), /readPkHash/);
  assert.throws(
    () => grantScopeArguments(scope, { ...binding, rpIdHash: new Uint8Array(31) }),
    RangeError,
  );
});

test('an object or caller field that is not 32 bytes throws, not hashes', () => {
  const args = grantScopeArguments(scope, { rpIdHash: zero, readPkHash: zero });
  const [u, sh, shc, read, color, kind, recipient, ...rest] = args;
  const short = new Uint8Array(31);
  assert.equal(grantObjectCommit(zero, args).length, 32);
  const withColor: GrantScopeArguments = [u, sh, shc, read, short, kind, recipient, ...rest];
  const withRecipient: GrantScopeArguments = [u, sh, shc, read, color, kind, short, ...rest];
  assert.throws(() => grantObjectCommit(zero, withColor), /color/);
  assert.throws(() => grantObjectCommit(zero, withRecipient), /recipient/);
  assert.throws(() => grantCallerCommit(zero, short), /caller/);
});
