import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import assert from 'node:assert/strict';
import { owsGrantSigner } from '../packages/agent/dist/index.js';
import { grantChallenge, bigEndian, littleEndian } from '../packages/core/dist/index.js';
import { JUBJUB_GENERATOR as G } from '../packages/core/dist/keys/challenge.js';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// WingRiders/ows-core fabf4a91, bindings/node. No existing vault or credentials.
test(
  'OWS typed authorization verifies against the Passport withdrawal challenge',
  { skip: !process.env.OWS_NODE_BINDING },
  async (t) => {
    /** @type {unknown} */
    const binding = createRequire(import.meta.url)(resolve(process.env.OWS_NODE_BINDING ?? ''));
    const ows = /** @type {{
       createKeyOnlyWallet(name:string,curve:string,bind:string,password:undefined,vault:string): Parameters<typeof owsGrantSigner>[0],
       signTypedData(id:string,chain:string,json:string,password:undefined,policy:undefined,vault:string):ReturnType<Parameters<typeof owsGrantSigner>[1]>
    }} */ (binding);
    const vault = mkdtempSync(join(tmpdir(), 'ows-grant-'));
    t.after(() => rmSync(vault, { recursive: true, force: true }));
    const address = '11'.repeat(32),
      networkId = 'stagenet';
    const wallet = ows.createKeyOnlyWallet(
      'grant',
      'jubjub',
      'midnight:stagenet:' + address,
      undefined,
      vault,
    );

    const key = owsGrantSigner(wallet, (id, chain, json) =>
      ows.signTypedData(id, chain, json, undefined, undefined, vault),
    );
    const ctx = {
      address,
      networkId,
      publicKey: await key.publicKey(),
      grantId: new Uint8Array(32).fill(3),
      issuedAt: 41n,
      nonce: 1n,
    };
    const payment = {
      color: new Uint8Array(32),
      amount: 9007199254740993n,
      recipient: new Uint8Array(32).fill(5),
    };
    const cancelled = owsGrantSigner(wallet, () => assert.fail('cancelled call reached OWS'));
    const options = { signal: AbortSignal.abort() };
    const error = { _tag: 'CancelledError', by: 'caller' };
    await assert.rejects(cancelled.publicKey(options), error);
    await assert.rejects(cancelled.signWithdrawal(ctx, payment, options), error);
    const auth = await key.signWithdrawal(ctx, payment);
    const check = grantChallenge('withdraw_unshielded', payment, ctx).bind(auth.commitment);
    assert.equal(check.grindNonce, auth.grindNonce);
    /** @type {unknown} */
    const curves = createRequire(new URL('../packages/core/package.json', import.meta.url))(
      '@noble/curves/misc.js',
    );
    const { jubjub } =
      /** @type {{jubjub:{Point:{fromAffine(p:{x:bigint,y:bigint}):typeof G}}}} */ (curves);
    const point = (/** @type {Uint8Array} */ b) =>
      jubjub.Point.fromAffine({ x: bigEndian(b.slice(0, 32)), y: bigEndian(b.slice(32)) });
    assert(
      G.multiply(bigEndian(auth.response)).equals(
        point(auth.commitment).add(point(ctx.publicKey).multiply(littleEndian(check.bytes))),
      ),
    );
    await assert.rejects(key.signWithdrawal({ ...ctx, networkId: 'other' }, payment), /not bound/);
  },
);
