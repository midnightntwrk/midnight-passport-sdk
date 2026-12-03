import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractOperation, ContractState } from '@midnight-ntwrk/compact-runtime';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import { AddressError, grantScopeArguments } from '@midnight-ntwrk/mn-passport-core';
import {
  AccountMissingError,
  GrantSpendRefusedError,
  buildGrantSpend,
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

const bounds = {
  color: '04'.repeat(32),
  perCallCap: 100n,
  cap: 1000n,
  maxCoinValue: 100n,
  expiresAt: null,
  recipient: null,
  caller: null,
};
const unshielded = { operations: ['withdraw_unshielded'], read: false, bounds } as const;
const noBinding = { rpIdHash: new Uint8Array(32), readPkHash: new Uint8Array(32) };

test('a spend amount of 0 or less, or a negative coin value, throws before any cap check', () => {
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

const dir = process.env.ACC_ARTIFACT_DIR;
const CIRCUIT = 'withdraw_unshielded_with_grant_jubjub';

test(
  'the grant spend builder refuses an unknown, revoked, stale, expired or unopened grant before it signs',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const artifact = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(
            await readFile(
              new URL('../../contract/generated/passport-manifest.json', import.meta.url),
            ),
          )
        : new Uint8Array(await readFile(join(dir ?? '', path))),
    );
    const state = new ContractState();
    const op = new ContractOperation();
    op.verifierKey = await artifact.read(`keys/${CIRCUIT}.verifier`);
    state.setOperation(CIRCUIT, op);
    const inputs = {
      state: { address, bytes: state.serialize(), block },
      ledgerParameters: new Uint8Array(),
      zswapChainState: new Uint8Array(),
      block,
    };
    const scope = grantScopeArguments(
      { ...unshielded, bounds: { ...bounds, color: '00'.repeat(32) } },
      noBinding,
    );
    const wallet = 'mn_addr_undeployed1gpq5ys6yg4rywjzfff95cn2wfag9z5jn2324v46ct9d9khzate0s38c6m6';
    const refusal = (stored: GrantRecord | undefined, nowMs = 0, recipient = wallet) =>
      buildGrantSpend(
        {
          artifact,
          contract: class {
            readonly used: never = assert.fail('a refused spend builds nothing');
          },
          networkId: 'undeployed',
          ttlSeconds: 60,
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
          indexer: { callInputs: async () => inputs, latestBlockTime: async () => nowMs },
          key: {
            scheme: 'jubjub',
            publicKey: async () => new Uint8Array(64),
            sign: () => assert.fail('a refused spend must not be signed'),
          },
          grant: {
            address,
            grantId: id,
            originHash: new Uint8Array(32),
            slot: 0,
            opening: { salt: new Uint8Array(32), scope, spent: 0n },
          },
        },
        { color: new Uint8Array(32), amount: 1n, recipient },
      ).then(
        () => assert.fail('the spend was not refused'),
        (e: unknown) =>
          e instanceof GrantSpendRefusedError || e instanceof AddressError
            ? e.reason
            : assert.fail(String(e)),
      );
    assert.equal(await refusal(undefined, 0, address), 'account');
    assert.deepEqual(
      [
        await refusal(undefined),
        await refusal(record({ active: false })),
        await refusal(record({ gen: 2n })),
        await refusal(record({}, 1_000n), 1_000_000),
        // The record's commitments are zero, so no opening matches them.
        await refusal(record()),
      ],
      ['unknown', 'revoked', 'stale', 'expired', 'opening'],
    );
  },
);
