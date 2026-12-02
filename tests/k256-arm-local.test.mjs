import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { buildDeviceCall } from '../packages/core/dist/chain.js';
import { createSoftwareKeyProvider, fromHex } from '../packages/core/dist/index.js';
import {
  createWavePrice,
  grantSpendCircuits,
  k256Signer,
  openAuthority,
  passkeySigner,
  planAddition,
  readCircuitSets,
  runBirth,
  saveRecord,
} from '../packages/owner/dist/index.js';
import { contractPoint } from '../packages/owner/dist/deploy/birth.js';
import { NETWORK_ID, birth, indexed, localSkip, openLocal, sessionPasskey } from './local-node.mjs';

const TIMEOUT_MS = 300_000;
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

test(
  'a p256-only account gains the k256 arm in a later session, a k256 key makes an owner call, then the test account retires its authority',
  { skip: localSkip(), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const { ledger, artifact, acc } = local;
    const { manifest } = artifact;
    const arm = manifest.circuits.k256;
    const account = await birth(local);
    t.after(() => account.kernel.dispose());
    const { address, record, store, site, authenticator } = account;
    const self = { bytes: fromHex(address) ?? assert.fail() };
    const opsOf = (/** @type {Uint8Array} */ bytes) =>
      ledger.ContractState.deserialize(bytes).operations().map(String);

    let proofs = 0;
    /**
     * @param {import('../packages/core/dist/chain.js').OwnerSigner | import('../packages/core/dist/chain.js').K256OwnerSigner} signer
     * @param {import('../packages/core/dist/chain.js').DeviceCall} call
     */
    const send = (signer, call) =>
      local.sender.send(
        async (options) => {
          const built = await buildDeviceCall(
            {
              artifact,
              contract: acc.Contract,
              ledger: acc.ledger,
              indexer: local.indexer,
              address,
              networkId: NETWORK_ID,
              ttlSeconds: 600,
              signer,
              options,
            },
            call,
          );
          proofs++;
          return local.prover.prove(built.transaction, [built.circuit], options);
        },
        { account: address, until: 'final', timeoutMs: TIMEOUT_MS },
      );

    // The indexer can lag the last birth wave, which holds the grant-spend set.
    const born = await indexed(
      local,
      address,
      (s, i) =>
        s.booted && grantSpendCircuits(manifest).every((c) => opsOf(i.state.bytes).includes(c)),
    );
    const sets = await readCircuitSets(ledger, manifest, born.state.bytes);
    assert.deepEqual(sets, {
      arms: { shared: 'complete', p256: 'complete', jubjub: 'partial', k256: 'absent' },
      grantSpend: 'complete',
      canAdd: true,
    });

    const provider = createSoftwareKeyProvider({
      scheme: 'k256',
      secretKey: new Uint8Array(randomBytes(32)),
    });
    const k256 = await k256Signer({ provider, module: acc });
    const pk = contractPoint(k256.publicKey);
    const append = () =>
      send(k256, { operation: 'append_inbox', entry: new Uint8Array(192).fill(7) });

    // The refusal comes from the circuit check in the build, so no proof and no fee.
    const paidBefore = local.fees.length;
    await assert.rejects(append(), {
      code: 'CIRCUIT_NOT_DEPLOYED',
      arm: 'k256',
    });
    assert.deepEqual([proofs, local.fees.length], [0, paidBefore]);

    // The birth price knows only the birth keys.
    const keys = new Map();
    for (const circuit of arm) keys.set(circuit, await local.verifierKey(circuit));
    const price = createWavePrice(ledger, {
      ledgerParameters: (await local.indexer.ledgerParameters()).bytes,
      networkId: NETWORK_ID,
      verifierKeys: keys,
    });
    const added = planAddition(record, { ledger, state: born.state.bytes, circuits: arm, price });
    const waves = added.plan.updates.length - record.plan.updates.length;
    await saveRecord(store, added);

    const credentialId = fromHex(record.passkey?.credentialId ?? '') ?? assert.fail('no passkey');
    const passkey = sessionPasskey(account);
    const promptsBefore = authenticator.prompts;
    const authority = await openAuthority(ledger, passkey, added);
    t.after(() => authority.dispose());

    const started = Date.now();
    const paidAdd = local.fees.length;
    await runBirth(added, {
      ledger,
      store,
      sender: local.sender,
      prover: local.prover,
      indexer: local.indexer,
      authority,
      booted: (/** @type {Uint8Array} */ bytes) => local.stateOf(bytes).booted,
      verifierKey: local.verifierKey,
      timeoutMs: TIMEOUT_MS,
      sleep,
    });
    assert.equal(authenticator.prompts - promptsBefore, 1);
    const paid = local.fees.slice(paidAdd);
    assert.equal(paid.length, waves);
    t.diagnostic(
      `k256 arm: ${arm.length} circuits, ${waves} waves, ${paid.length} transactions, ${Date.now() - started} ms, DUST paid (specks): ${paid.map((f) => f.paid).join('; ')}`,
    );

    const armed = await indexed(local, address, (_s, i) =>
      arm.every((c) => opsOf(i.state.bytes).includes(c)),
    );
    assert.equal(
      (await readCircuitSets(ledger, manifest, armed.state.bytes)).arms.k256,
      'complete',
    );

    const signer = passkeySigner({
      ...site,
      credentialId,
      publicKey: fromHex(record.passkey?.publicKey ?? '') ?? assert.fail(),
      module: acc,
    });
    const entryAt = (/** @type {bigint} */ epoch, /** @type {bigint} */ counter) =>
      acc.pureCircuits.derive_device_entry_with_k256(self, pk, 0n, epoch, counter);
    const enrolledAt = local.stateOf(armed.state.bytes).device_epoch;
    await send(signer, { operation: 'add_device', entry: entryAt(enrolledAt, 0n) });
    const enrolled = local.stateOf(
      (await indexed(local, address, (s) => s.devices.member(entryAt(enrolledAt, 0n)))).state.bytes,
    );

    await append();
    const after = local.stateOf(
      (await indexed(local, address, (s) => s.auth_nonce === enrolled.auth_nonce + 1n)).state.bytes,
    );
    assert.deepEqual(
      [
        after.devices.member(entryAt(after.device_epoch, 1n)),
        after.devices.member(entryAt(after.device_epoch, 0n)),
      ],
      [true, false],
    );

    // Only retire the disposable account created above. Production retirement is an owner decision.
    const current = await indexed(local, address, (s) => s.auth_nonce === after.auth_nonce);
    const { counter } = ledger.ContractState.deserialize(current.state.bytes).maintenanceAuthority;
    const retire = new ledger.ReplaceAuthority(
      new ledger.ContractMaintenanceAuthority([], 1, counter + 1n),
    );
    const update = new ledger.MaintenanceUpdate(address, [retire], counter);
    const signed = update.addSignature(0n, authority.sign(update.dataToSign));
    const intent = ledger.Intent.new(new Date(Date.now() + 600_000)).addMaintenanceUpdate(signed);
    const bytes = ledger.Transaction.fromParts(
      NETWORK_ID,
      undefined,
      undefined,
      intent,
    ).serialize();
    await local.sender.send(
      (options) => local.prover.prove({ stage: 'unproven', bytes }, [], options),
      { account: address, until: 'final', timeoutMs: TIMEOUT_MS },
    );
    const retired = await indexed(
      local,
      address,
      (_s, i) =>
        ledger.ContractState.deserialize(i.state.bytes).maintenanceAuthority.committee.length === 0,
    );
    const state = retired.state.bytes;
    assert.equal((await readCircuitSets(ledger, manifest, state)).canAdd, false);
    assert.throws(
      () => planAddition(added, { ledger, state, circuits: manifest.circuits.jubjub, price }),
      { code: 'AUTHORITY_RETIRED' },
    );
  },
);
