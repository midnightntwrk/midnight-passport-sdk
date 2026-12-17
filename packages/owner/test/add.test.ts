import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as ledger from '@midnightntwrk/ledger-v9';
import { openAccArtifact, type AccManifest } from '@midnight-ntwrk/mn-passport-contract';
import {
  grantSpendCircuits,
  loadRecord,
  openAuthority,
  planAddition,
  readCircuitSets,
  runBirth,
  saveRecord,
  type SignedBirthRecord,
  type WavePrice,
} from '@midnight-ntwrk/mn-passport-owner';
import { prfInputs } from '../dist/kernel/index.js';
import { AuthorityKey } from '../dist/kernel/account-keys.js';
import { ACTIVATION, FakeChain, memoryStore, testRecord, verifierKey } from './fake-chain.js';
import { prf, prfPasskey } from './fake-webauthn.js';
import { VERIFIER_KEY_HEX } from './fixtures/verifier-key.js';

const oneEach: WavePrice = (_kind, circuits) => (circuits.length === 1 ? 0.4 : 0.8);
const GRANT = ['withdraw_unshielded_with_grant_jubjub', 'withdraw_shielded_with_grant_jubjub'];

const pin = await openAccArtifact(
  async () =>
    new Uint8Array(
      await readFile(new URL('../../contract/generated/passport-manifest.json', import.meta.url)),
    ),
);

/** The grant-spend set is `GRANT`. Each key is the fake chain's key, unless `pinned` says another. */
function manifestOf(pinned: Readonly<Record<string, string>> = {}): AccManifest {
  const sha = createHash('sha256').update(Buffer.from(VERIFIER_KEY_HEX, 'hex')).digest('hex');
  return {
    ...pin.manifest,
    circuits: { shared: [], p256: [], jubjub: GRANT, k256: [] },
    files: new Map(GRANT.map((c) => [`keys/${c}.verifier`, { size: 0, sha256: pinned[c] ?? sha }])),
  };
}

test('the grant-spend set of the pinned build is the three JubJub grant withdrawals', () => {
  assert.deepEqual([...grantSpendCircuits(pin.manifest)].sort(), [
    'withdraw_shielded_to_contract_with_grant_jubjub',
    'withdraw_shielded_with_grant_jubjub',
    'withdraw_unshielded_with_grant_jubjub',
  ]);
});

/** A booted account, with its authority under the PRF of `prfPasskey`. */
async function liveAccount(): Promise<{
  chain: FakeChain;
  run: (record: SignedBirthRecord | undefined) => Promise<SignedBirthRecord>;
  store: ReturnType<typeof memoryStore>;
  done: SignedBirthRecord;
}> {
  const chain = new FakeChain();
  const store = memoryStore();
  const { first } = await prfInputs();
  const { key: authority, wrapped } = await AuthorityKey.create(ledger, prf(first));
  const record = testRecord(authority.verifyingKey, Buffer.from(wrapped.wrap).toString('hex'));
  const run = async (r: SignedBirthRecord | undefined) => {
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

test('a live account gains new circuits after its birth updates, once each', async () => {
  const { chain, run, store, done } = await liveAccount();
  const state = chain.state?.serialize();
  assert.ok(state);
  const before = await readCircuitSets(ledger, manifestOf(), state);
  assert.deepEqual([before.grantSpend, before.canAdd], ['absent', true]);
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
  const after = chain.state?.serialize() ?? assert.fail('no state');
  assert.equal((await readCircuitSets(ledger, manifestOf(), after)).grantSpend, 'complete');
  // A key that is not the pinned one cannot verify a call, so the set is not complete.
  const changed = manifestOf({ [GRANT[1] ?? '']: '00'.repeat(32) });
  assert.equal((await readCircuitSets(ledger, changed, after)).grantSpend, 'partial');
});

test('an account with a retired authority cannot plan an addition', async () => {
  const { done } = await liveAccount();
  const retired = new ledger.ContractState();
  retired.maintenanceAuthority = new ledger.ContractMaintenanceAuthority([], 1, 2n);
  assert.equal((await readCircuitSets(ledger, manifestOf(), retired.serialize())).canAdd, false);
  assert.throws(
    () =>
      planAddition(done, { ledger, state: retired.serialize(), circuits: GRANT, price: oneEach }),
    { code: 'AUTHORITY_RETIRED' },
  );
});
