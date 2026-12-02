import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChargedState } from '@midnight-ntwrk/compact-runtime';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  createCoinStore,
  createSoftwareKeyProvider,
  deviceChallenge,
  heldCoinWitness,
} from '@midnight-ntwrk/mn-passport-core';

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

type Circuit = (context: unknown, ...args: unknown[]) => Promise<CallResult>;
interface CallResult {
  readonly result: unknown;
  readonly context: {
    readonly callContext: {
      readonly currentQueryContext: { readonly state: ChargedState };
      readonly currentZswapLocalState: {
        readonly inputs: unknown[];
        readonly outputs: { readonly coinInfo: { readonly value: bigint } }[];
      };
    };
  };
}
interface Compiled {
  Contract: new (witnesses: object) => {
    initialState(
      context: unknown,
      ...args: unknown[]
    ): Promise<{
      currentContractState: { readonly data: ChargedState };
    }>;
    readonly impureCircuits: Record<string, Circuit>;
  };
  pureCircuits: {
    derive_boot_commitment_with_jubjub(salt: Uint8Array, pk: object): Uint8Array;
  };
  ledger(state: ChargedState): { readonly auth_nonce: bigint };
}

const big = (bytes: Uint8Array): bigint => BigInt(`0x${Buffer.from(bytes).toString('hex')}`);
const point = (xy: Uint8Array) => ({ x: big(xy.subarray(0, 32)), y: big(xy.subarray(32)) });

test(
  'with the compiled module, a shielded withdraw spends the coin that the held_coin witness gives',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const artifact = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(await readFile(MANIFEST))
        : new Uint8Array(await readFile(join(dir ?? '', path))),
    );
    const copy = new URL('acc-module-spend.js', import.meta.url);
    await writeFile(copy, await artifact.read('contract/index.js'));
    const compiled = (await import(copy.href)) as Compiled;
    const runtime = await import('@midnight-ntwrk/compact-runtime');

    const device = createSoftwareKeyProvider({
      scheme: 'jubjub',
      secretKey: new Uint8Array(32).fill(3),
    });
    const publicKey = await device.publicKey();
    const pk = point(publicKey);
    const salt = new Uint8Array(randomBytes(32));
    const coinPublicKey = { bytes: new Uint8Array(randomBytes(32)) };
    const address = runtime.sampleContractAddress();
    const noCoin = { held_coin: () => assert.fail('no coin read') };
    const born = await new compiled.Contract(noCoin).initialState(
      runtime.createConstructorContext(undefined, coinPublicKey),
      compiled.pureCircuits.derive_boot_commitment_with_jubjub(salt, pk),
      new Uint8Array(32),
      pk,
      new Uint8Array(64),
      1n,
      0n,
      new Uint8Array(32),
    );
    let state = born.currentContractState.data;
    const call = async (witnesses: object, circuit: string, ...args: unknown[]) => {
      const context = runtime.createCircuitContext({
        circuitId: circuit,
        contractAddress: address,
        coinPublicKeyOrZswapState: coinPublicKey,
        contractState: state,
        privateState: undefined,
      });
      const impure = new compiled.Contract(witnesses).impureCircuits[circuit];
      assert.ok(impure);
      const done = await impure(context, ...args);
      state = done.context.callContext.currentQueryContext.state;
      return done;
    };
    await call(noCoin, 'activate_initial_device_with_jubjub', pk, salt);

    const color = new Uint8Array(32).fill(4);
    const store = createCoinStore();
    // A local run checks no tree membership, so any position stands for the chain's.
    store.hold({ nonce: new Uint8Array(32).fill(1), color, value: 50n }, 9n);
    const selected = store.select(color, 20n);
    assert.ok(selected);
    const recipient = new Uint8Array(32).fill(8);
    const auth = await device.sign(
      deviceChallenge(
        'jubjub',
        'withdraw_shielded',
        { recipient, color, amount: 20n, coin: selected },
        { address, publicKey, authNonce: compiled.ledger(state).auth_nonce },
      ),
    );
    assert.ok(auth.scheme === 'jubjub');
    const spent = await call(
      heldCoinWitness(store, selected),
      'withdraw_shielded_with_jubjub',
      { bytes: recipient },
      color,
      20n,
      pk,
      0n,
      point(auth.commitment),
      big(auth.response),
      auth.grindNonce,
    );
    const zswap = spent.context.callContext.currentZswapLocalState;
    assert.deepEqual(zswap.inputs, [{ nonce: selected.nonce, color, value: 50n, mt_index: 9n }]);
    assert.deepEqual(
      zswap.outputs.map((o) => o.coinInfo.value),
      [20n, 30n],
    );
    assert.equal(compiled.ledger(state).auth_nonce, 1n);
  },
);
