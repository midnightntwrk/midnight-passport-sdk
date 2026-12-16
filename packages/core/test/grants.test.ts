import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractOperation, ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  AddressError,
  encodePaymentAddress,
  grantCommitments,
  grantObjectCommit,
  grantOriginHash,
  grantScopeArguments,
  grantSpentCommit,
  littleEndian,
} from '@midnight-ntwrk/mn-passport-core';
import {
  AccountMissingError,
  GrantSpendRefusedError,
  buildGrantSpend,
  checkGrantAnswer,
  checkGrantSpend,
  checkHeldGrant,
  grantActiveAt,
  readGrant,
  reconcileGrantWithdrawal,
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

const ledgerWith = (stored: GrantRecord | undefined) => () => ({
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
  unshielded_balances: [[new Uint8Array(32).fill(4), 1000n]],
});
const stateWith = (circuits: readonly string[]) => {
  const state = new ContractState();
  for (const circuit of circuits) {
    const op = new ContractOperation();
    // Any real key: the check without an artifact compares none.
    op.verifierKey = readFileSync(
      new URL('../../adapter-prover-remote/test/fixtures/owner_call.verifier', import.meta.url),
    );
    state.setOperation(circuit, op);
  }
  return {
    state: { address, bytes: state.serialize(), block },
    ledgerParameters: new Uint8Array(),
    zswapChainState: new Uint8Array(),
    block,
  };
};
const inputs = stateWith(['withdraw_unshielded_with_grant_jubjub']);

const read = (stored: GrantRecord | undefined, found = true) =>
  readGrant(
    {
      address,
      indexer: { callInputs: async () => (found ? inputs : undefined) },
      module: { ledger: ledgerWith(stored) },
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

const withdrawalScope = grantScopeArguments(unshielded, noBinding);

test('the held-grant check says go only for a live, unexpired grant that the opening opens', async () => {
  const wallet = { kind: 'unshielded', address: new Uint8Array(32).fill(7) } as const;
  const networkId = 'undeployed';
  const scope = grantScopeArguments(
    {
      ...unshielded,
      bounds: { ...bounds, recipient: { kind: 'user', value: '07'.repeat(32) } },
    },
    noBinding,
  );
  const salt = new Uint8Array(32).fill(9);
  const opened = (over: Partial<GrantRecord> = {}, expires_at = 0n, spent = 0n) => {
    const base = record(over, expires_at);
    return {
      ...base,
      spent_commit: grantSpentCommit(salt, spent),
      scope: { ...base.scope, object_commit: grantObjectCommit(salt, scope) },
    };
  };
  const spend = {
    color: new Uint8Array(32).fill(4),
    amount: 100n,
    recipient: encodePaymentAddress(wallet, networkId),
  } as const;
  const grant = { address, grantId: id, originHash: new Uint8Array(32), slot: 0 };
  const check = async (
    stored: GrantRecord | undefined,
    {
      recipient = spend.recipient,
      nowMs = 0,
      spent = 0n,
      amount = 100n,
      balance = 1000n,
      pending,
    }: {
      recipient?: string;
      nowMs?: number | null;
      spent?: bigint;
      amount?: bigint;
      balance?: bigint;
      pending?: bigint[];
    } = {},
  ) => {
    const answer = await checkHeldGrant(
      {
        networkId,
        ledger: () => ({
          ...ledgerWith(stored)(),
          unshielded_balances: [[new Uint8Array(32).fill(4), balance]],
        }),
        indexer: {
          callInputs: async () => inputs,
          latestBlockTime: async () => nowMs ?? undefined,
        },
      },
      { ...grant, opening: { salt, scope, spent }, ...(pending && { pending }) },
      { ...spend, amount, recipient },
    );
    return answer.ok ? answer.read.status : answer.reason;
  };

  assert.deepEqual(
    [
      await check(opened()),
      await check(opened({}, 1_000n), { nowMs: 999_999 }),
      await check(undefined),
      await check(opened({ active: false })),
      await check(opened({ epoch: 1n })),
      await check(opened({}, 1_000n), { nowMs: 1_000_000 }),
      // No block time: the expiry cannot be shown to hold.
      await check(opened({}, 1_000n), { nowMs: null }),
      // The grantee claims less spent than the record commits to.
      await check(opened(), { spent: 1n }),
      await check(opened(), { amount: 101n }),
      await check(opened({}, 0n, 950n), { spent: 950n, amount: 51n }),
      await check(opened(), { balance: 99n }),
      await check(opened(), { balance: 100n }),
      // An old save has no transaction ID, even if one of its totals matches.
      await check(opened({}, 0n, 150n), { spent: 100n, pending: [130n, 150n] }),
      await check(opened({}, 0n, 150n), { spent: 100n, pending: [130n] }),
    ],
    [
      'live',
      'live',
      'unknown',
      'revoked',
      'stale',
      'expired',
      'expired',
      'opening',
      'per-call-cap',
      'cap',
      'balance',
      'live',
      'legacy-pending',
      'legacy-pending',
    ],
  );
  assert.equal(
    await check(opened(), {
      recipient: encodePaymentAddress({ ...wallet, address: new Uint8Array(32) }, networkId),
    }),
    'recipient',
  );
  await assert.rejects(
    check(opened(), {
      recipient: encodePaymentAddress(wallet, 'preview'),
    }),
    { code: 'ADDRESS_INVALID', reason: 'network' },
  );
  await assert.rejects(
    checkHeldGrant(
      {
        networkId,
        ledger: ledgerWith(opened()),
        indexer: {
          callInputs: () => Promise.reject(new Error('indexer down')),
          latestBlockTime: async () => 0,
        },
      },
      { ...grant, opening: { salt, scope, spent: 0n } },
      spend,
    ),
    /indexer down/,
  );
  // A grant that an account born before the grant-spend set took.
  await assert.rejects(
    checkHeldGrant(
      {
        networkId,
        ledger: ledgerWith(opened()),
        indexer: { callInputs: async () => stateWith([]), latestBlockTime: async () => 0 },
      },
      { ...grant, opening: { salt, scope, spent: 0n } },
      spend,
    ),
    { code: 'CIRCUIT_NOT_DEPLOYED' },
  );
});

test('a reload checks all withdrawal attempts before another spend', async () => {
  const grant = {
    address,
    grantId: id,
    originHash: new Uint8Array(32),
    slot: 0,
    opening: { salt: new Uint8Array(32), scope: withdrawalScope, spent: 100n },
    pending: [110n],
    withdrawal: {
      id: 'payment',
      attempts: [
        { id: 'a', deadline: 10 },
        { id: 'b', deadline: 20 },
      ],
    },
  };
  const indexer = {
    transaction: async () => undefined,
    latestBlockTime: async () => 20,
  };
  const waiting = await reconcileGrantWithdrawal(indexer, grant);
  assert.equal(waiting.outcome, 'pending');
  assert.equal(waiting.grant, grant);
  const absent = await reconcileGrantWithdrawal(
    { ...indexer, latestBlockTime: async () => 21 },
    grant,
  );
  assert.equal(absent.outcome, 'expired');
  assert.equal(absent.grant.opening.spent, 100n);
  assert.equal(absent.grant.withdrawal, undefined);
  const sent = await reconcileGrantWithdrawal(
    {
      ...indexer,
      transaction: async (tx) =>
        tx === 'a' ? { id: tx, result: 'succeeded', level: 'final', block } : undefined,
    },
    grant,
  );
  assert.equal(sent.outcome, 'sent');
  assert.equal(sent.grant.opening.spent, 110n);
  assert.equal(sent.grant.withdrawal, undefined);
});

test('a granted answer is refused unless it matches the request and opens the record on chain', async () => {
  const salt = new Uint8Array(32).fill(9);
  const commits = grantCommitments(salt, unshielded, noBinding);
  const base = record();
  const opens = {
    ...base,
    spent_commit: commits.spentCommit,
    scope: {
      ...base.scope,
      object_commit: commits.objectCommit,
      rp_commit: commits.rpCommit,
      caller_commit: commits.callerCommit,
    },
  };
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  // A stand-in for the circuit: any function of every input does.
  const derive = (
    self: { readonly bytes: Uint8Array },
    pk: { readonly x: bigint; readonly y: bigint },
    originHash: Uint8Array,
    slot: bigint,
  ) =>
    Uint8Array.from(Buffer.from(`${hex(self.bytes)}:${pk.x}:${pk.y}:${hex(originHash)}:${slot}`));
  const publicKey = Uint8Array.from({ length: 64 }, (_, i) => i);
  const request = {
    chain: 'midnight:undeployed',
    account: address,
    clientId: 'https://a.example',
    publicKey,
    scope: unshielded,
  };
  const grantId = (clientId = request.clientId) =>
    Buffer.from(
      derive(
        { bytes: Buffer.from(address, 'hex') },
        { x: littleEndian(publicKey.subarray(0, 32)), y: littleEndian(publicKey.subarray(32)) },
        grantOriginHash(clientId),
        0n,
      ),
    ).toString('hex');
  const given = {
    chain: request.chain,
    account: address,
    grant_id: grantId(),
    scope_salt: '09'.repeat(32),
    grant: { slot: 0, scope: unshielded },
  };
  const reason = async (change: Partial<typeof given> = {}, stored: GrantRecord | null = opens) => {
    const answer = await checkGrantAnswer(
      {
        module: {
          ledger: ledgerWith(stored ?? undefined),
          pureCircuits: { derive_grant_id_with_jubjub: derive },
        },
        indexer: { callInputs: async () => inputs },
      },
      request,
      { ...given, ...change },
    );
    return answer.ok ? 'ok' : answer.reason;
  };
  const wider = { ...unshielded, bounds: { ...bounds, cap: 1001n } };
  const narrower = { ...unshielded, bounds: { ...bounds, cap: 999n } };
  assert.equal(await reason(), 'ok');
  assert.equal(await reason({ chain: 'midnight:preview' }), 'answer');
  assert.equal(await reason({ account: 'cd'.repeat(32) }), 'answer');
  assert.equal(await reason({ grant: { slot: 1, scope: unshielded } }), 'answer');
  assert.equal(await reason({ grant: { slot: 0, scope: wider } }), 'answer');
  assert.equal(await reason({ grant_id: grantId('https://b.example') }), 'grant-id');
  assert.equal(await reason({}, null), 'not-indexed');
  assert.equal(await reason({}, { ...opens, active: false }), 'not-live');
  assert.equal(await reason({ scope_salt: '08'.repeat(32) }), 'opening');
  // The record holds the request's cap, so an answer that names a narrower one does not open it.
  assert.equal(await reason({ grant: { slot: 0, scope: narrower } }), 'opening');
});

const dir = process.env.ACC_ARTIFACT_DIR;
const CIRCUIT = 'withdraw_unshielded_with_grant_jubjub';

test(
  'the grant spend builder signs nothing for a grant that the check refuses',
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
    const refusal = (stored: GrantRecord | undefined, recipient = wallet, typed = false) =>
      buildGrantSpend(
        {
          artifact,
          contract: class {
            readonly used: never = assert.fail('a refused spend builds nothing');
          },
          networkId: 'undeployed',
          ttlSeconds: 60,
          ledger: ledgerWith(stored),
          indexer: { callInputs: async () => inputs, latestBlockTime: async () => 0 },
          key: typed
            ? {
                publicKey: async () => assert.fail('a refused spend must not open the wallet'),
                signWithdrawal: async () => assert.fail('a refused spend must not reach OWS'),
              }
            : {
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
    assert.equal(await refusal(undefined, address), 'account');
    for (const typed of [false, true])
      assert.equal(await refusal(record({ active: false }), wallet, typed), 'revoked');
  },
);
