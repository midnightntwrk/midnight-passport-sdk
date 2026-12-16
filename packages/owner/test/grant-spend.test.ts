import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  be32,
  bigEndian,
  createSoftwareKeyProvider,
  fromHex,
  grantChallenge,
  grantCommitments,
  grantScopeArguments,
  randomJubjubScalar,
  toHex,
  type GrantScopeArguments,
} from '@midnight-ntwrk/mn-passport-core';
import {
  checkGrantSpend,
  grantRemaining,
  readGrant,
  type GrantOpening,
  type GrantSpend,
} from '@midnight-ntwrk/mn-passport-core/chain';
import type { GrantScope } from '@midnight-ntwrk/mn-passport-protocol';
import { bornAccount, dir } from './compiled-account.js';

const block = { height: 1, hash: '00'.repeat(32) };
const color = new Uint8Array(32).fill(4);
const pinned = new Uint8Array(32).fill(7);
const caller = '09'.repeat(32);

test(
  'with the compiled module, the spend checks answer from the record and the opening',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const born = await bornAccount('acc-module-grant-spend.js');
    const { compiled, address } = born;
    // The circuits make each record here, so a TypeScript hash that drifts fails the checks.
    const circuits = compiled.pureCircuits;
    const issued: GrantScope = {
      operations: ['withdraw_unshielded'],
      read: false,
      bounds: {
        color: '04'.repeat(32),
        perCallCap: 100n,
        cap: 1000n,
        maxCoinValue: 100n,
        expiresAt: null,
        recipient: { kind: 'user', value: '07'.repeat(32) },
        caller,
      },
    };
    const binding = { rpIdHash: new Uint8Array(32), readPkHash: new Uint8Array(32) };
    const scope = grantScopeArguments(issued, binding);
    const salt = new Uint8Array(randomBytes(32));
    const grantId = new Uint8Array(randomBytes(32));
    const { scopeDigest } = grantCommitments(salt, issued, binding);
    await born.signed({ circuit: 'issue_grant', grantId, scopeDigest, scope, salt });
    const state = new ContractState();
    state.data = born.state();
    const grant = await readGrant(
      {
        module: compiled,
        address,
        indexer: {
          callInputs: async () => ({
            state: { address, bytes: state.serialize(), block },
            ledgerParameters: new Uint8Array(),
            zswapChainState: new Uint8Array(),
            block,
          }),
        },
      },
      grantId,
    );
    assert.ok(grant);
    const { record } = grant;

    const opening: GrantOpening = { salt, scope, spent: 0n };
    const direct = {
      operation: 'withdraw_unshielded',
      color,
      amount: 100n,
      recipient: pinned,
    } as const;
    const spend = { ...direct, caller };
    const check = (s: GrantSpend, open = opening) => checkGrantSpend(record, open, s);
    assert.deepEqual(check(spend), { ok: true });
    const refusals = [
      check(spend, { ...opening, salt: new Uint8Array(32) }),
      // The record holds the spent total as a commitment; a wrong count opens nothing.
      check(spend, { ...opening, spent: 1n }),
      check({ ...spend, operation: 'withdraw_shielded', coinValue: 100n }),
      check(direct),
      check({ ...spend, caller: '0a'.repeat(32) }),
      check({ ...spend, color: new Uint8Array(32) }),
      check({ ...spend, amount: 101n }),
      check({ ...spend, recipient: new Uint8Array(32) }),
    ].map((r) => (r.ok ? 'ok' : r.reason));
    assert.deepEqual(refusals, [
      'opening',
      'opening',
      'operation',
      'caller',
      'caller',
      'color',
      'per-call-cap',
      'recipient',
    ]);

    // A shielded grant pinned to a zswap key: the pin holds only for the shielded withdraw.
    const [, , , , , , , , ...bounds] = scope;
    const shieldedScope: GrantScopeArguments = [
      true,
      true,
      true,
      true,
      color,
      2n,
      pinned,
      100n,
      ...bounds,
    ];
    const shielded = {
      ...record,
      scope: {
        ...record.scope,
        op_withdraw_shielded: true,
        op_withdraw_shielded_to_contract: true,
        object_commit: circuits.derive_grant_object_commit(salt, color, 2n, pinned, 100n),
      },
    };
    const open = { ...opening, scope: shieldedScope };
    const shieldedSpend: GrantSpend = { ...spend, operation: 'withdraw_shielded', coinValue: 100n };
    const shieldedSpends: GrantSpend[] = [
      shieldedSpend,
      { ...shieldedSpend, operation: 'withdraw_shielded_to_contract', coinValue: 100n },
      { ...shieldedSpend, operation: 'withdraw_shielded', coinValue: 101n },
    ];
    assert.deepEqual(
      shieldedSpends.map((s) => {
        const r = checkGrantSpend(shielded, open, s);
        return r.ok ? 'ok' : r.reason;
      }),
      ['ok', 'recipient', 'coin-value'],
    );

    // After spends of 950: the cap leaves 50, below the per-call cap.
    const later = { ...record, spent_commit: circuits.derive_grant_spent_commit(salt, 950n) };
    const spent = { ...opening, spent: 950n };
    assert.deepEqual(checkGrantSpend(later, spent, { ...spend, amount: 50n }), {
      ok: true,
    });
    assert.deepEqual(checkGrantSpend(later, spent, { ...spend, amount: 51n }), {
      ok: false,
      reason: 'cap',
    });
    assert.deepEqual(grantRemaining(later, spent), { perCall: 50n, lifetime: 50n });
    assert.deepEqual(grantRemaining(record, opening), {
      perCall: 100n,
      lifetime: 1000n,
    });
    assert.equal(grantRemaining(later, opening), undefined);
  },
);

test(
  "a grantee's JubJub challenge is the compiled circuit's, for the bytes and the grind nonce",
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const { compiled, address } = await bornAccount('acc-module-grant-challenge.js');
    const circuit = compiled.pureCircuits.challenge_withdraw_unshielded_with_grant_jubjub;
    const random = (n: number) => new Uint8Array(randomBytes(n));
    const point = async () => {
      const secretKey = be32(randomJubjubScalar(random));
      const bytes = await createSoftwareKeyProvider({ scheme: 'jubjub', secretKey }).publicKey();
      return { x: bigEndian(bytes.subarray(0, 32)), y: bigEndian(bytes.subarray(32)), bytes };
    };
    for (let i = 0; i < 4; i++) {
      const pk = await point();
      const r = await point();
      const args = { color: random(32), amount: 2n ** 127n + 3n, recipient: random(32) };
      const context = {
        address,
        publicKey: pk.bytes,
        grantId: random(32),
        issuedAt: 2n ** 63n + 5n,
        nonce: BigInt(i),
      };
      const bound = grantChallenge('withdraw_unshielded', args, context).bind(r.bytes);
      const expected = circuit(
        { bytes: fromHex(address) ?? assert.fail() },
        { x: r.x, y: r.y },
        { x: pk.x, y: pk.y },
        context.grantId,
        context.issuedAt,
        args.color,
        args.amount,
        { bytes: args.recipient },
        context.nonce,
        bound.grindNonce,
      );
      assert.equal(toHex(bound.bytes), toHex(expected));
    }
  },
);
