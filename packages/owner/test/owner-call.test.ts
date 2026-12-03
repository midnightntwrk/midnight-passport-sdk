import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCoinStore, deviceChallenge } from '@midnight-ntwrk/mn-passport-core';
import type { OwnerSigner } from '@midnight-ntwrk/mn-passport-core/chain';
import {
  AccountMismatchError,
  createPasskey,
  passkeySigner,
} from '@midnight-ntwrk/mn-passport-owner';
import { contractPoint } from '@midnight-ntwrk/mn-passport-core';
import { fakeEntry, fakePureCircuits } from './fake-chain.js';
import { fakeAuthenticator, fakePlatform, site } from './fake-webauthn.js';
import { bornAccount, dir } from './compiled-account.js';

async function newPasskey(secretKey?: Uint8Array<ArrayBuffer>) {
  const { authenticator, webauthn } = fakeAuthenticator(secretKey);
  const passkeySite = { ...site, platform: fakePlatform(webauthn) };
  const { passkey } = await createPasskey({
    ...passkeySite,
    rpName: 'Passport',
    user: { name: 'a', displayName: 'A' },
    userId: new Uint8Array(32).fill(0xab),
  });
  return { authenticator, passkey, passkeySite };
}

test('the passkey signs at the counter of its live entry in the ledger epoch, and without one it stops before the prompt', async () => {
  const { authenticator, passkey, passkeySite } = await newPasskey();
  const module = { pureCircuits: fakePureCircuits };
  const signer = passkeySigner({ ...passkeySite, ...passkey, module });
  const address = 'ab'.repeat(32);
  const pk = contractPoint(passkey.publicKey);
  const state = (deviceEpoch: bigint, entries: readonly string[]) => ({
    address,
    authNonce: 3n,
    deviceEpoch,
    devices: { member: (e: Uint8Array) => entries.includes(Buffer.from(e).toString('hex')) },
  });
  const counterOf = async (deviceEpoch: bigint, entry: string): Promise<unknown> =>
    Reflect.get(
      Object(await signer.authorize(challenge, state(deviceEpoch, [entry]))),
      'use_counter',
    );
  const challenge = new Uint8Array(32).fill(2);
  const prompts = authenticator.prompts;
  // One device: its entry is at `auth_nonce`.
  assert.equal(await counterOf(0n, fakeEntry(address, pk, 0n, 3n)), 3n);
  // Another device signed twice since this passkey's last call.
  assert.equal(await counterOf(0n, fakeEntry(address, pk, 0n, 1n)), 1n);
  // A passkey enrolled after a recovery.
  assert.equal(await counterOf(1n, fakeEntry(address, pk, 1n, 0n)), 0n);
  await assert.rejects(
    signer.authorize(challenge, state(1n, [fakeEntry(address, pk, 0n, 0n)])),
    AccountMismatchError,
  );
  await assert.rejects(signer.authorize(challenge, state(0n, [])), AccountMismatchError);
  assert.equal(authenticator.prompts - prompts, 3);
});

test(
  'with the compiled module, the passkey signer and the owner call arguments pass the p256 circuits, also for a second passkey after a removal',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const born = await bornAccount('acc-module-owner-call.js');
    const { compiled, address, signer, authenticator, passkey, policy, noCoin } = born;
    const { authorize, signed, run } = born;
    const prompts = authenticator.prompts;

    const color = new Uint8Array(32).fill(4);
    const store = createCoinStore();
    // A local run checks no tree membership, so any position stands for the chain's.
    store.hold({ nonce: new Uint8Array(32).fill(1), color, value: 50n }, 9n);
    const coin = store.select(color, 20n);
    assert.ok(coin);
    const recipient = {
      kind: 'shielded' as const,
      coinPublicKey: new Uint8Array(32).fill(8),
      encryptionPublicKey: new Uint8Array(32).fill(6),
    };
    const { heldCoinWitness } = await import('@midnight-ntwrk/mn-passport-core');
    const spent = await signed(
      { circuit: 'withdraw_shielded', color, amount: 20n, recipient, coin, store },
      heldCoinWitness(store, coin),
    );
    const zswap = spent.context.callContext.currentZswapLocalState;
    assert.deepEqual(zswap.inputs, [{ nonce: coin.nonce, color, value: 50n, mt_index: 9n }]);
    const outputs = zswap.outputs;
    assert.deepEqual(
      outputs.map((o) => o.coinInfo.value),
      [20n, 30n],
    );
    // The change that `buildOwnerCall` reads from the circuit result.
    assert.deepEqual(
      [
        Reflect.get(Object(spent.result), 'is_some'),
        Reflect.get(Object(Reflect.get(Object(spent.result), 'value')), 'value'),
      ],
      [true, 30n],
    );

    const before = compiled.ledger(born.state()).inbox_count;
    await signed({ circuit: 'append_inbox', entry: new Uint8Array(192).fill(3) });
    assert.equal(compiled.ledger(born.state()).inbox_count, before + 1n);
    assert.equal(compiled.ledger(born.state()).auth_nonce, 2n);
    assert.equal(authenticator.prompts - prompts, 2);

    const second = await newPasskey(new Uint8Array(32).fill(6));
    const secondSigner = passkeySigner({
      ...second.passkeySite,
      ...second.passkey,
      module: compiled,
    });
    const entryOf = (publicKey: Uint8Array, counter: bigint) =>
      compiled.pureCircuits.derive_device_entry_with_p256(
        { bytes: new Uint8Array(Buffer.from(address, 'hex')) },
        contractPoint(publicKey),
        policy,
        0n,
        counter,
      );
    const deviceCall = async (
      by: OwnerSigner,
      operation: 'add_device' | 'remove_device',
      entry: Uint8Array,
    ) => {
      const context = { address, publicKey: by.publicKey };
      const auth = await authorize(
        by,
        (authNonce) =>
          deviceChallenge('p256', operation, { entry }, { ...context, authNonce }).bytes,
      );
      await run(noCoin, `${operation}_with_p256`, [entry, auth]);
    };
    await deviceCall(signer, 'add_device', entryOf(second.passkey.publicKey, 0n));
    // The second passkey's entry is at counter 0 while `auth_nonce` is 3.
    await deviceCall(secondSigner, 'remove_device', entryOf(passkey.publicKey, 3n));
    await signed(
      { circuit: 'append_inbox', entry: new Uint8Array(192).fill(4) },
      noCoin,
      secondSigner,
    );
    assert.equal(compiled.ledger(born.state()).auth_nonce, 5n);
  },
);
