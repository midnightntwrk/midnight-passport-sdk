import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import { TemporaryBootKey } from '../dist/kernel/index.js';
import {
  bootstrapNetwork,
  signedBootCommitment,
  signedBootIntent,
  type SignedBootCircuits,
} from '../dist/deploy/signed-boot.js';

interface Vectors {
  inputs: {
    caip2Id: string;
    genesis: string;
    anchorHeight: string;
    anchorHash: string;
    address: string;
    Q: { x: string; y: string };
    pk: { x: string; y: string };
    policy: { rp_id_hash: string; origin: string };
  };
  outputs: {
    network: string;
    boot: string;
    intent: string;
    canonicalSignature: {
      R: { x: string; y: string };
      s: string;
      grindNonce: string;
    };
  };
}

// A fixed copy of the passport file. A wrong shape fails the vector asserts below.
const vectors = JSON.parse(
  await readFile(new URL('../test/fixtures/signed-boot-vectors.json', import.meta.url), 'utf8'),
) as Vectors;
const { inputs, outputs } = vectors;
const bytes = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex');
const be32 = (n: string) => BigInt(n).toString(16).padStart(64, '0');
const point = (p: { x: string; y: string }) => ({ x: BigInt(p.x), y: BigInt(p.y) });
const network = {
  caip2Id: inputs.caip2Id,
  genesisHash: bytes(inputs.genesis),
  anchorHeight: BigInt(inputs.anchorHeight),
  anchorHash: bytes(inputs.anchorHash),
};
const policy = {
  rpIdHash: bytes(inputs.policy.rp_id_hash),
  origin: Buffer.from(inputs.policy.origin, 'hex').toString('ascii'),
};
const passkey = bytes(be32(inputs.pk.x) + be32(inputs.pk.y));

// The fixture's public scalars: secret 5, then nonce 7. Each read is 64 bytes, big-endian.
const scalars =
  (...values: bigint[]) =>
  () =>
    bytes((values.shift() ?? assert.fail('no scalar left')).toString(16).padStart(128, '0'));

// The contract's SHA-256 recipe, so that a swapped argument of the wrapper shows.
const le = (n: bigint, length: number) =>
  Uint8Array.from({ length }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));
const intentRecipe = (
  net: Uint8Array,
  rp: Uint8Array,
  origin: Uint8Array,
  epoch: bigint,
  nonce: bigint,
) =>
  createHash('sha256')
    .update(Buffer.from('mip-0013:boot:activate[v1]'))
    .update(le(1n, 2))
    .update(net)
    .update(bytes(inputs.address))
    .update(bytes(outputs.boot))
    .update(le(2n, 1))
    .update(le(1n, 2))
    .update(le(BigInt(inputs.pk.x), 32))
    .update(le(BigInt(inputs.pk.y), 32))
    .update(rp)
    .update(origin)
    .update(le(epoch, 4))
    .update(le(nonce, 8))
    .digest('hex');

test('a network config that is not canonical is refused before the circuit', () => {
  const circuits = { derive_bootstrap_network: () => assert.fail('the circuit ran') };
  for (const config of [
    { ...network, caip2Id: 'midnight:Undeployed' },
    { ...network, caip2Id: 'cardano:mainnet' },
    { ...network, genesisHash: new Uint8Array(32) },
    { ...network, anchorHeight: 0n },
  ]) {
    assert.throws(() => bootstrapNetwork(circuits, config), RangeError);
  }
});

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const dir = process.env.ACC_ARTIFACT_DIR;

test(
  'with the compiled module, the key gives the fixture network, boot, intent, and signature',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async (t) => {
    const artifact = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(await readFile(MANIFEST))
        : new Uint8Array(await readFile(join(dir ?? '', path))),
    );
    const copy = new URL('acc-module-boot-key.js', import.meta.url);
    await writeFile(copy, await artifact.read('contract/index.js'));
    const { pureCircuits: circuits } = (await import(copy.href)) as {
      pureCircuits: SignedBootCircuits;
    };

    const net = bootstrapNetwork(circuits, network);
    assert.equal(hex(net), outputs.network);
    const key = TemporaryBootKey.create(circuits, scalars(5n, 7n));
    assert.deepEqual(key.publicKey, point(inputs.Q));
    const boot = signedBootCommitment(circuits, net, key.publicKey, policy);
    assert.equal(hex(boot), outputs.boot);

    const approval = key.approve(bytes(outputs.intent));
    const expected = outputs.canonicalSignature;
    assert.deepEqual(approval.sigR, point(expected.R));
    assert.equal(approval.sigS, BigInt(expected.s));
    // Nonces 0 to 6 give a challenge at or over the order.
    assert.equal(approval.grindNonce, BigInt(expected.grindNonce));

    await t.test(
      'the intent is the recipe at epoch 0 and nonce 0, for its own network and policy',
      () => {
        const rp = bytes(inputs.policy.rp_id_hash);
        const origin = bytes(inputs.policy.origin);
        // The recipe matches the fixture's intent, which it computed at epoch 3 and nonce 9.
        assert.equal(intentRecipe(net, rp, origin, 3n, 9n), outputs.intent);
        const target = { network: net, address: inputs.address, boot, passkey, policy };
        assert.equal(
          hex(signedBootIntent(circuits, target)),
          intentRecipe(net, rp, origin, 0n, 0n),
        );

        const other = bootstrapNetwork(circuits, { ...network, anchorHeight: 124n });
        const otherIntent = signedBootIntent(circuits, { ...target, network: other });
        assert.equal(hex(otherIntent), intentRecipe(other, rp, origin, 0n, 0n));
        assert.notEqual(hex(otherIntent), hex(signedBootIntent(circuits, target)));
        const otherPolicy = { ...policy, origin: 'http://localhost:8974' };
        assert.notEqual(
          hex(signedBootIntent(circuits, { ...target, policy: otherPolicy })),
          hex(signedBootIntent(circuits, target)),
        );
      },
    );

    key.dispose();
    assert.throws(() => key.approve(bytes(outputs.intent)), /disposed/);
  },
);
