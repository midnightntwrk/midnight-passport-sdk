import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as ledger from '@midnightntwrk/ledger-v9';
import { openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  canAddCircuits,
  grantSpendCircuits,
  loadRecord,
  openAuthority,
  planAddition,
  planBirth,
  runBirth,
  saveRecord,
  prfInputs,
  type AnyBirthRecord,
  type WavePrice,
} from '@midnight-ntwrk/mn-passport-owner';
import { AuthorityKey } from '../dist/kernel/account-keys.js';
import {
  ACTIVATION,
  FakeChain,
  memoryStore,
  testRecord,
  testSignedRecord,
  verifierKey,
} from './fake-chain.js';
import { prf, prfPasskey } from './fake-webauthn.js';

const oneEach: WavePrice = (_kind, circuits) => (circuits.length === 1 ? 0.4 : 0.8);
const GRANT = ['withdraw_unshielded_with_grant_jubjub', 'withdraw_shielded_with_grant_jubjub'];

test('the grant-spend set of the pinned build is the three JubJub grant withdrawals', async () => {
  const bytes = await readFile(
    new URL('../../contract/generated/passport-manifest.json', import.meta.url),
  );
  const { manifest } = await openAccArtifact(async () => new Uint8Array(bytes));
  assert.deepEqual([...grantSpendCircuits(manifest)].sort(), [
    'withdraw_shielded_to_contract_with_grant_jubjub',
    'withdraw_shielded_with_grant_jubjub',
    'withdraw_unshielded_with_grant_jubjub',
  ]);
  const plan = planBirth({
    manifest,
    arm: 'p256',
    price: () => 0.01,
    then: grantSpendCircuits(manifest),
  });
  assert.deepEqual(plan.updates.at(-1), grantSpendCircuits(manifest));
});

/** A booted account of either mode, with its authority under the PRF of `prfPasskey`. */
async function liveAccount(version: 1 | 2 = 1): Promise<{
  chain: FakeChain;
  run: (record: AnyBirthRecord | undefined) => Promise<AnyBirthRecord>;
  store: ReturnType<typeof memoryStore>;
  done: AnyBirthRecord;
}> {
  const chain = new FakeChain();
  const store = memoryStore();
  const { first } = await prfInputs();
  const { key: authority, wrapped } = await AuthorityKey.create(ledger, prf(first));
  const v1 = testRecord(authority.verifyingKey, Buffer.from(wrapped.wrap).toString('hex'));
  const record: AnyBirthRecord =
    version === 1
      ? v1
      : {
          ...testSignedRecord(v1),
          deviceKey: undefined,
          passkey: { credentialId: '07', publicKey: '00'.repeat(64) },
        };
  const run = async (r: AnyBirthRecord | undefined) => {
    assert.ok(r);
    // A later session opens the key again from the stored wrap.
    const again = await openAuthority(ledger, prfPasskey(), r);
    return runBirth(r, {
      ledger,
      store,
      sender: chain.sender,
      prover: chain.prover,
      indexer: chain.indexer,
      authority: again,
      booted: () => chain.booted,
      // A booted account needs no activation.
      ...(!chain.booted && { activate: async () => ACTIVATION }),
      verifierKey,
      timeoutMs: 5_000,
      sleep: async () => {},
    });
  };
  const done = await run(record);
  return { chain, run, store, done };
}

for (const version of [1, 2] as const)
  test(`a live account of record version ${String(version)} gains new circuits after its birth updates, once each`, async () => {
    const { chain, run, store, done } = await liveAccount(version);
    const state = chain.state?.serialize();
    assert.ok(state);
    const added = planAddition(done, { ledger, state, circuits: GRANT, price: oneEach });
    assert.deepEqual(added.plan.updates.slice(2), [[GRANT[0]], [GRANT[1]]]);
    assert.equal(planAddition(added, { ledger, state, circuits: GRANT, price: oneEach }), added);
    await saveRecord(store, added);

    chain.stopAfter = 'update@2';
    await assert.rejects(run(added));
    chain.stopAfter = undefined;
    chain.earlier = 'lands';
    await run(await loadRecord(store, added.address));
    assert.deepEqual(chain.sent.slice(4), ['update@2', 'update@3']);
    const ops = chain.state?.operations().map(String) ?? [];
    assert.ok(GRANT.every((c) => ops.includes(c)));
  });

test('an account with a retired authority cannot plan an addition', async () => {
  const { chain, done } = await liveAccount();
  const retired = new ledger.ContractState();
  retired.maintenanceAuthority = new ledger.ContractMaintenanceAuthority([], 1, 2n);
  assert.ok(chain.state && canAddCircuits(ledger, chain.state.serialize()));
  assert.equal(canAddCircuits(ledger, retired.serialize()), false);
  assert.throws(
    () =>
      planAddition(done, { ledger, state: retired.serialize(), circuits: GRANT, price: oneEach }),
    { code: 'AUTHORITY_RETIRED' },
  );
});
