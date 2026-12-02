import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { grantScopeArguments } from '@midnight-ntwrk/mn-passport-core';
import {
  AccountMissingError,
  checkGrantSpend,
  grantActiveAt,
  readGrant,
  type GrantRecord,
} from '@midnight-ntwrk/mn-passport-core/chain';

const block = { height: 1, hash: '00'.repeat(32) };
const address = 'ab'.repeat(32);
const id = new Uint8Array(32).fill(1);
const record = (over: Partial<GrantRecord> = {}, expires_at = 0n): GrantRecord => ({
  epoch: 2n,
  gen: 3n,
  issued_at: 1n,
  nonce: 0n,
  spent_commit: new Uint8Array(32),
  window_start: 0n,
  window_spent: 0n,
  active: true,
  scope: {
    op_withdraw_unshielded: true,
    op_withdraw_shielded: false,
    op_withdraw_shielded_to_contract: false,
    read: false,
    object_commit: new Uint8Array(32),
    per_call_cap: 100n,
    cap: 1000n,
    expires_at,
    rp_commit: new Uint8Array(32),
    read_pk_hash: new Uint8Array(32),
    window_len: 0n,
    window_cap: 0n,
    caller_commit: new Uint8Array(32),
  },
  ...over,
});

const read = (stored: GrantRecord | undefined, found = true) =>
  readGrant(
    {
      address,
      indexer: {
        callInputs: async () =>
          found
            ? {
                state: { address, bytes: new ContractState().serialize(), block },
                ledgerParameters: new Uint8Array(),
                zswapChainState: new Uint8Array(),
                block,
              }
            : undefined,
      },
      module: {
        ledger: () => ({
          enc_key: new Uint8Array(32),
          auth_nonce: 0n,
          inbox_count: 0n,
          inbox: { member: () => false, lookup: () => assert.fail() },
          device_epoch: 2n,
          grant_generation: 3n,
          grants: {
            member: () => stored !== undefined,
            lookup: () => stored ?? assert.fail(),
          },
        }),
      },
    },
    id,
  );

test('a grant reads revoked or stale exactly as the contract refuses it', async () => {
  assert.equal((await read(record()))?.status, 'live');
  assert.equal((await read(record({ active: false })))?.status, 'revoked');
  // A revoke of all grants bumps the generation; a device-set change bumps the epoch.
  assert.equal((await read(record({ gen: 2n })))?.status, 'stale');
  assert.equal((await read(record({ epoch: 1n })))?.status, 'stale');
  assert.equal(await read(undefined), undefined);
  await assert.rejects(read(record(), false), AccountMissingError);
});

test('a grant acts strictly before its expiry, and 0 never expires', async () => {
  const expiring = await read(record({}, 1_000n));
  assert.ok(expiring);
  assert.equal(grantActiveAt(expiring, 999n), true);
  assert.equal(grantActiveAt(expiring, 1_000n), false);
  const forever = await read(record());
  assert.ok(forever);
  assert.equal(grantActiveAt(forever, 1n << 63n), true);
  const stale = await read(record({ gen: 0n }));
  assert.ok(stale);
  assert.equal(grantActiveAt(stale, 0n), false);
});

test('a spend amount of 0 or less, or a negative coin value, throws before any cap check', () => {
  const bounds = {
    color: '04'.repeat(32),
    perCallCap: 100n,
    cap: 1000n,
    maxCoinValue: 100n,
    expiresAt: null,
    recipient: null,
    caller: null,
  };
  const binding = { rpIdHash: new Uint8Array(32), readPkHash: new Uint8Array(32).fill(1) };
  const scope = grantScopeArguments(
    { operations: ['withdraw_shielded'], read: true, bounds },
    binding,
  );
  const opening = { salt: new Uint8Array(32), scope, spent: 0n };
  const spend = { color: new Uint8Array(32), recipient: new Uint8Array(32), amount: 1n };
  const check = (amount: bigint, coinValue: bigint) =>
    checkGrantSpend(record(), opening, {
      ...spend,
      operation: 'withdraw_shielded',
      amount,
      coinValue,
    });
  assert.throws(() => check(-1n, 1n), RangeError);
  assert.throws(() => check(0n, 1n), RangeError);
  assert.throws(() => check(1n, -1n), RangeError);
});
