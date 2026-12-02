import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { buildDeviceCall } from '../packages/core/dist/chain.js';
import { fromHex } from '../packages/core/dist/index.js';
import { createWaasKeyProvider, createWaasMetadata } from '../packages/adapter-waas/dist/index.js';
import { createStubWaas } from '../packages/dev/dist/index.js';
import {
  enrollBackupKey,
  k256Signer,
  passkeySigner,
  readBackupKey,
} from '../packages/owner/dist/index.js';
import { contractPoint } from '../packages/owner/dist/deploy/birth.js';
import { NETWORK_ID, birth, indexed, localSkip, openLocal } from './local-node.mjs';

const TIMEOUT_MS = 300_000;
// The account gains the k256 circuits at birth until a live account can add them.
const K256 = ['add_device_with_k256', 'append_inbox_with_k256'];

test(
  'a p256 account enrolls a k256 backup key, and the key makes one owner call on the local node',
  { skip: localSkip(), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const account = await birth(local, undefined, { update: K256 });
    const { address, record, site, authenticator } = account;
    const birthPrompts = authenticator.prompts;
    const opsOf = (/** @type {Uint8Array} */ bytes) =>
      local.ledger.ContractState.deserialize(bytes).operations().map(String);
    // An owner call reads the indexer, which can be behind the end of the birth.
    await indexed(
      local,
      address,
      (s, i) => s.booted && K256.every((c) => opsOf(i.state.bytes).includes(c)),
    );

    const passkey = record.passkey ?? assert.fail('no passkey');
    const common = {
      artifact: local.artifact,
      contract: local.acc.Contract,
      ledger: local.acc.ledger,
      indexer: local.indexer,
      address,
      networkId: NETWORK_ID,
      ttlSeconds: 600,
      module: local.acc,
    };
    // The WaaS adapter over the provider fake, so the entry must fit the provider's object.
    const waas = createStubWaas({ secretKey: new Uint8Array(randomBytes(32)) });
    const provider = createWaasKeyProvider(waas);
    const metadata = createWaasMetadata(waas);
    const publicKey = await enrollBackupKey({
      ...common,
      metadata,
      provider,
      isolation: 'environment-and-origin',
      passkey: passkeySigner({
        ...site,
        credentialId: fromHex(passkey.credentialId) ?? assert.fail(),
        publicKey: fromHex(passkey.publicKey) ?? assert.fail(),
        module: local.acc,
      }),
      prover: local.prover,
      sender: local.sender,
      timeoutMs: TIMEOUT_MS,
    });
    const enrollPrompts = authenticator.prompts - birthPrompts;
    const self = { bytes: fromHex(address) ?? assert.fail() };
    const entryAt = (/** @type {bigint} */ epoch, /** @type {bigint} */ counter) =>
      local.acc.pureCircuits.derive_device_entry_with_k256(
        self,
        contractPoint(publicKey),
        0n,
        epoch,
        counter,
      );
    const enrolled = local.stateOf(
      (await indexed(local, address, (s) => s.devices.member(entryAt(s.device_epoch, 0n)))).state
        .bytes,
    );
    assert.deepEqual(await readBackupKey({ ...common, metadata }), {
      state: 'enrolled',
      publicKey,
      current: true,
    });

    const signer = await k256Signer({ provider, module: local.acc });
    const entry = new Uint8Array(192).fill(7);
    const status = await local.sender.send(
      async (options) => {
        const built = await buildDeviceCall(
          { ...common, signer, options },
          { operation: 'append_inbox', entry },
        );
        return local.prover.prove(built.transaction, [built.circuit], options);
      },
      { account: address, until: 'final', timeoutMs: TIMEOUT_MS },
    );
    assert.equal(status.result, 'succeeded');
    const after = local.stateOf(
      (await indexed(local, address, (s) => s.auth_nonce === enrolled.auth_nonce + 1n)).state.bytes,
    );
    assert.ok(
      after.devices.member(entryAt(after.device_epoch, 1n)),
      'the entry moved to counter 1',
    );
    assert.ok(!after.devices.member(entryAt(after.device_epoch, 0n)));
    assert.equal(enrollPrompts, 1);
    assert.equal(authenticator.prompts, birthPrompts + 1, 'the k256 call needs no passkey');
    t.diagnostic(
      `passkey prompts: birth ${birthPrompts}, enrollment ${enrollPrompts}, k256 call 0; auth_nonce ${enrolled.auth_nonce} -> ${after.auth_nonce}`,
    );
  },
);
