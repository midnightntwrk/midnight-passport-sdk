import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { passportWasm } from '../packages/adapter-browser/dist/esbuild.js';
import { MANIFEST_FILE } from '../packages/contract/dist/index.js';
import { grantRemaining, readGrant } from '../packages/core/dist/chain.js';
import { encodePaymentAddress, fromHex } from '../packages/core/dist/index.js';
import { bundle, findChromium, openPage } from './chromium.mjs';
import {
  AUTHORIZER_PAGE,
  passportHost,
  passportTls,
  grantBuild,
  dappPage,
  ownerCredential,
  serveOrigin,
  testAuthorizer,
  until,
} from './fixtures/grant-ceremony.mjs';
import {
  NETWORK_ID,
  birth,
  dustOf,
  fundNight,
  indexed,
  localSkip,
  openLocal,
} from './local-node.mjs';
import { parseJson } from '../scripts/json.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const DAPP = 'http://localhost:5283';
const AUTHORIZER = `https://${passportHost}:5284`;
// The hosted prover sends no CORS headers, so the dApp reaches it through its own gateway.
const GATEWAY = 'http://localhost:5285';
const CIRCUIT = 'withdraw_unshielded_with_grant_jubjub';
const NIGHT = new Uint8Array(32);
const bin = findChromium();
const seconds = (/** @type {number} */ ms) => Math.round(ms / 100) / 10;

/**
 * The dApp's spend, added to the ceremony page. It reuses that page's `platform`, `hex`,
 * `createIndexer` and `grantKey`, and spends the grant that `/cb` holds in `window.held`.
 * @param {{ module: string, indexerUrl: string, nodeUrl: string, sponsorUrl: string }} at
 */
const spendPage = (at) => `
  import { nodeBroadcast, sponsorFees } from '@passport-internal/adapter-broadcast';
  import { remoteProver } from '@passport-internal/adapter-prover-remote';
  import { withdrawWithGrant } from '@passport-internal/connect';
  import { openAccArtifact } from '@passport-internal/contract';
  import { createSender, proverDisclosure, storeConsentRecord } from '@passport-internal/core';
  const calls = { prove: 0, pay: 0, proveMs: 0, paid: '' };
  const wire = async () => {
    const module = await import(${JSON.stringify(at.module)});
    const artifact = await openAccArtifact(async (path) => {
      const answer = await fetch('/acc/' + path);
      if (!answer.ok) throw new Error(path + ': ' + answer.status);
      return new Uint8Array(await answer.arrayBuffer());
    });
    const indexer = createIndexer({
      indexerUrl: ${JSON.stringify(at.indexerUrl)},
      indexerWsUrl: ${JSON.stringify(at.indexerUrl.replace(/^http/, 'ws'))} + '/ws',
      nodeUrl: ${JSON.stringify(at.nodeUrl)},
      http: platform.http,
      pollMs: 500,
    });
    const remote = remoteProver({
      url: ${JSON.stringify(GATEWAY)},
      platform,
      verifierKey: ({ circuitId }) => artifact.read('keys/' + circuitId + '.verifier'),
      consent: {
        disclosure: proverDisclosure('dApp prover gateway'),
        ask: async () => 'accepted',
        record: storeConsentRecord(platform.store, 'dapp/prover-consent'),
      },
      defaultTimeoutMs: 600_000,
    });
    const sponsor = sponsorFees({ url: ${JSON.stringify(at.sponsorUrl)}, platform, requestTimeoutMs: 180_000 });
    const broadcast = nodeBroadcast({ url: ${JSON.stringify(at.nodeUrl)}, platform, indexer, pollMs: 500 });
    const fees = {
      pay: async (tx, options) => {
        calls.pay++;
        const paid = await sponsor.pay(tx, options);
        calls.paid = hex(paid.bytes);
        return paid;
      },
    };
    const prover = {
      prove: async (tx, ids, options) => {
        calls.prove++;
        const from = performance.now();
        const proven = await remote.prove(tx, ids, options);
        calls.proveMs = performance.now() - from;
        return proven;
      },
    };
    return { module, artifact, indexer, prover, sender: createSender({ fees, broadcast, indexer }) };
  };
  let wired;
  window.spend = async (amount, recipient) => {
    wired ??= wire();
    const { module, artifact, indexer, prover, sender } = await wired;
    const grant = window.held;
    const before = { prove: calls.prove, pay: calls.pay };
    const counted = () => ({ proves: calls.prove - before.prove, pays: calls.pay - before.pay });
    const from = performance.now();
    try {
      const done = await withdrawWithGrant(
        {
          artifact, contract: module.Contract, ledger: module.ledger, indexer,
          networkId: 'undeployed', ttlSeconds: 1200, key: grantKey(platform, grant), grant,
          prover, sender, timeoutMs: 300_000,
          onSending: async (sending) => { window.held = { ...grant, ...sending }; },
        },
        { color: new Uint8Array(32), amount: BigInt(amount),
          recipient },
      );
      window.held = { ...grant, opening: done.grant.opening };
      return {
        result: done.status.result, id: done.status.id, block: done.status.block.height,
        spent: String(done.grant.opening.spent), ms: performance.now() - from,
        proveMs: calls.proveMs, paid: calls.paid, ...counted(),
      };
    } catch (error) {
      return { error: error.name, reason: error.reason, message: String(error.message),
        ms: performance.now() - from, ...counted() };
    }
  };
`;

test(
  'a grant made by the connect ceremony withdraws from a dApp page with the owner closed',
  {
    skip: localSkip(['MN_LOCAL_FUNDER_URL']) || (!bin && 'no Chromium on this machine'),
    timeout: 3_600_000,
  },
  async (t) => {
    assert.ok(bin);
    const need = (/** @type {string} */ name) => process.env[name] ?? assert.fail(name);
    const local = await openLocal();
    const fee = (/** @type {Uint8Array} */ bytes) =>
      local.indexer.ledgerParameters().then((p) => dustOf(local.ledger, bytes, p.bytes));
    const lastFee = () => {
      const f = local.fees.at(-1) ?? assert.fail('no fee');
      return `fee ${f.fee}, sponsor paid ${f.paid}`;
    };
    const sponsorPaid = async () => {
      const health = new URL('/health', need('MN_LOCAL_SPONSOR_URL'));
      return /** @type {{ paid: number }} */ (parseJson(await (await fetch(health)).text())).paid;
    };

    const at = {
      module: join(need('ACC_ARTIFACT_DIR'), 'contract/index.js'),
      indexerUrl: need('MN_LOCAL_INDEXER_URL'),
      nodeUrl: need('MN_LOCAL_NODE_URL'),
    };
    const dappBundle = await bundle(
      dappPage({ authorizer: AUTHORIZER, ...at }) +
        spendPage({ ...at, sponsorUrl: need('MN_LOCAL_SPONSOR_URL') }),
      [passportWasm()],
      grantBuild,
    );
    // The dApp serves the manifest and the one verifier key its call needs, nothing more.
    await mkdir(join(dappBundle.outdir, 'acc/keys'), { recursive: true });
    await copyFile(
      join(root, 'packages/contract/generated/passport-manifest.json'),
      join(dappBundle.outdir, 'acc', MANIFEST_FILE),
    );
    await copyFile(
      join(need('ACC_ARTIFACT_DIR'), `keys/${CIRCUIT}.verifier`),
      join(dappBundle.outdir, `acc/keys/${CIRCUIT}.verifier`),
    );
    const authorizerBundle = await bundle(AUTHORIZER_PAGE, [passportWasm()], grantBuild);

    // 1. Birth, then 1000 NIGHT in.
    const ownerKey = new Uint8Array(randomBytes(32));
    let started = Date.now();
    const account = await birth(local, undefined, {
      at: { rpId: passportHost, origin: AUTHORIZER },
      secretKey: ownerKey,
    });
    const { address, authenticator } = account;
    const births = local.fees.map((f) => `${f.fee}/${f.paid}`).join(' ');
    t.diagnostic(
      `birth: ${seconds(Date.now() - started)} s, ${authenticator.prompts} owner prompts, ` +
        `${local.fees.length} calls, fee/paid ${births}; account ${address}`,
    );
    started = Date.now();
    await fundNight(local, address, 1000n);
    t.diagnostic(`deposit 1000 NIGHT: ${seconds(Date.now() - started)} s, the funder pays`);

    // 2. The ceremony. The owner signs in the authorizer tab, as in the ceremony's own test.
    /** @type {import('./chromium.mjs').Page | undefined} */
    let page;
    const owner = testAuthorizer({ local, account, iss: AUTHORIZER, page: () => page });
    const { module } = owner;

    /** @type {string[]} */
    const log = [];
    let forwarded = 0;
    const gateway = createServer((request, response) => {
      response.setHeader('access-control-allow-origin', DAPP);
      if (request.method === 'OPTIONS') {
        response
          .writeHead(204, {
            'access-control-allow-methods': 'POST',
            'access-control-allow-headers': '*',
          })
          .end();
        return;
      }
      const relay = async () => {
        /** @type {Buffer[]} */
        const chunks = [];
        for await (const chunk of request) {
          assert.ok(Buffer.isBuffer(chunk));
          chunks.push(chunk);
        }
        const upstream = await fetch(`${need('MN_LOCAL_PROVER_URL')}${request.url ?? ''}`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.concat(chunks),
        });
        forwarded++;
        const out = Buffer.from(await upstream.arrayBuffer());
        response.writeHead(upstream.status, { 'content-type': 'application/octet-stream' });
        response.end(out);
      };
      relay().catch(() => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
    });
    await new Promise((done) => gateway.listen(5285, 'localhost', () => done(undefined)));
    const dappServer = await serveOrigin({
      port: 5283,
      outdir: dappBundle.outdir,
      pages: ['/', '/cb'],
      log,
    });
    const { tls, flags } = passportTls();
    const authorizerServer = await serveOrigin({
      port: 5284,
      tls,
      outdir: authorizerBundle.outdir,
      pages: ['/grant'],
      log,
      headers: {
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
        'content-security-policy': "frame-ancestors 'none'",
      },
      routes: { '/issue': owner.issue },
    });
    try {
      page = await openPage(bin, `${DAPP}/`, flags);
      const { signCounts } = await ownerCredential(page, account, ownerKey);

      const now = Math.floor(Date.now() / 1000);
      const expiresAt = now + 86_400;
      await until(page, `location.origin === ${JSON.stringify(DAPP)} && !!window.connect`);
      started = Date.now();
      // The call navigates away, so it is not awaited.
      await page.evaluate(
        `void window.connect(${JSON.stringify({ account: address, now, expiresAt })})`,
      );
      const shown = await until(
        page,
        `location.origin === ${JSON.stringify(AUTHORIZER)} && window.shown`,
      );
      assert.equal(typeof shown, 'string');
      assert.match(
        /** @type {string} */ (shown),
        /^http:\/\/localhost:5283 asks: May withdraw unshielded/,
      );
      const toConsent = Date.now() - started;
      const atConsent = await signCounts();
      started = Date.now();
      await page.evaluate('void window.approve()');
      await until(page, `location.origin === ${JSON.stringify(DAPP)} && !!window.result`, 600_000);
      const held = /** @type {Record<string, unknown>} */ (await page.evaluate('window.result'));
      assert.equal(held.result, 'granted', JSON.stringify(held));
      const granted = await signCounts();
      t.diagnostic(
        `ceremony: consent after ${seconds(toConsent)} s, approve to checked ` +
          `${seconds(Date.now() - started)} s, issue ${seconds(owner.issues[0]?.ms ?? 0)} s, ${lastFee()}; ` +
          `prompts dApp ${atConsent.dapp}, owner ${granted.owner}`,
      );
      assert.deepEqual([atConsent.dapp, granted.owner], [0, 1]);

      // 3. The owner closes. Its kernel goes, its server stops, and its page left by the redirect.
      account.kernel.dispose();
      authorizerServer.close();
      owner.close();
      const toAuthorizer = log.filter((l) => l.startsWith('5284 ')).length;

      // 4. and 5. The dApp page withdraws under its grant key, and the chain shows it.
      const to = encodePaymentAddress(
        { kind: 'unshielded', address: new Uint8Array(randomBytes(32)) },
        NETWORK_ID,
      );
      const paidBefore = await sponsorPaid();
      const spend = /** @type {Record<string, string | number>} */ (
        await page.evaluate(`window.spend(40, ${JSON.stringify(to)})`)
      );
      assert.equal(spend.result, 'succeeded', JSON.stringify(spend));
      assert.deepEqual([spend.proves, spend.pays, spend.spent], [1, 1, '40']);
      const spendFee = await fee(fromHex(String(spend.paid)) ?? assert.fail());
      t.diagnostic(
        `spend 40: final in ${seconds(Number(spend.ms))} s, prove ${seconds(Number(spend.proveMs))} s, ` +
          `fee ${spendFee.fee}, sponsor paid ${spendFee.paid}, block ${String(spend.block)}`,
      );
      const outputs = (await local.indexer.unshieldedOutputs(String(spend.id))) ?? [];
      assert.ok(
        outputs.some((o) => o.owner === to && o.value === 40n && o.color === '00'.repeat(32)),
        'no output of 40 NIGHT to the recipient',
      );
      await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 960n);
      const grantId = fromHex(String(held.grantId)) ?? assert.fail();
      const read =
        (await readGrant({ module, indexer: local.indexer, address }, grantId)) ?? assert.fail();
      const salt = fromHex(String(held.salt)) ?? assert.fail();
      assert.deepEqual(grantRemaining(read.record, { salt, spent: 40n }), {
        perCall: 100n,
        lifetime: 960n,
      });

      // 6. Over the per-call cap: a typed refusal, with no proof and no fee.
      const over = /** @type {Record<string, unknown>} */ (
        await page.evaluate(`window.spend(101, ${JSON.stringify(to)})`)
      );
      t.diagnostic(`spend 101: ${JSON.stringify(over)}`);
      assert.deepEqual(
        [over.error, over.reason, over.proves, over.pays],
        ['GrantSpendRefusedError', 'per-call-cap', 0, 0],
      );
      assert.equal((await sponsorPaid()) - paidBefore, 1);
      const after = await indexed(local, address, () => true);
      assert.equal(local.stateOf(after.state.bytes).unshielded_balances.lookup(NIGHT), 960n);

      // Nothing of the owner ran during the spends.
      assert.deepEqual(await signCounts(), granted);
      assert.equal(log.filter((l) => l.startsWith('5284 ')).length, toAuthorizer);
      t.diagnostic(`gateway forwarded ${forwarded} prover calls`);
      for (const server of [dappServer, authorizerServer])
        assert.equal(server.failure(), undefined);
    } finally {
      await page?.close();
      dappServer.close();
      authorizerServer.close();
      gateway.closeAllConnections();
      gateway.close();
      account.kernel.dispose();
    }
  },
);
