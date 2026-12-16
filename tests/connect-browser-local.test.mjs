import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { passportWasm } from '../packages/adapter-browser/dist/esbuild.js';
import { readGrant } from '../packages/core/dist/chain.js';
import { fromHex, toHex } from '../packages/core/dist/index.js';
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
import { birth, localSkip, openLocal } from './local-node.mjs';

const DAPP = 'http://localhost:5281';
const AUTHORIZER = `https://${passportHost}:5282`;
const bin = findChromium();
const seconds = (/** @type {number} */ from) => Math.round((Date.now() - from) / 100) / 10;

test(
  'a dApp asks for a grant, the user approves on the authorizer, and the dApp holds a live grant',
  {
    skip: localSkip() || (!bin && 'no Chromium on this machine'),
    timeout: 3_600_000,
  },
  async (t) => {
    assert.ok(bin && process.env.ACC_ARTIFACT_DIR);
    const local = await openLocal();
    const need = (/** @type {string} */ name) => process.env[name] ?? assert.fail(name);
    const ownerKey = new Uint8Array(randomBytes(32));
    let started = Date.now();
    const account = await birth(local, undefined, {
      at: { rpId: passportHost, origin: AUTHORIZER },
      secretKey: ownerKey,
    });
    const { address } = account;
    t.diagnostic(`birth: ${seconds(started)} s, account ${address}`);

    const dappBundle = await bundle(
      dappPage({
        authorizer: AUTHORIZER,
        module: join(need('ACC_ARTIFACT_DIR'), 'contract/index.js'),
        indexerUrl: need('MN_LOCAL_INDEXER_URL'),
        nodeUrl: need('MN_LOCAL_NODE_URL'),
      }),
      [passportWasm()],
      grantBuild,
    );
    const authorizerBundle = await bundle(AUTHORIZER_PAGE, [passportWasm()], grantBuild);
    /** @type {string[]} */
    const log = [];
    /** @type {import('./chromium.mjs').Page | undefined} */
    let page;
    const { issue, issues, module } = testAuthorizer({
      local,
      account,
      iss: AUTHORIZER,
      page: () => page,
    });
    const { tls, flags } = passportTls();
    const servers = [
      await serveOrigin({ port: 5281, outdir: dappBundle.outdir, pages: ['/', '/cb'], log }),
      await serveOrigin({
        port: 5282,
        tls,
        outdir: authorizerBundle.outdir,
        pages: ['/grant'],
        log,
        headers: {
          'referrer-policy': 'no-referrer',
          'cross-origin-opener-policy': 'same-origin',
          'content-security-policy': "frame-ancestors 'none'",
        },
        routes: { '/issue': issue },
      }),
    ];
    try {
      page = await openPage(bin, `${DAPP}/`, flags);
      const { signCounts } = await ownerCredential(page, account, ownerKey);
      const now = () => Math.floor(Date.now() / 1000);
      const expiresAt = now() + 86_400;
      /** @param {number} at */
      const connect = async (at) => {
        assert.ok(page);
        await until(page, `location.origin === ${JSON.stringify(DAPP)} && !!window.connect`);
        // The call navigates away, so it is not awaited.
        await page.evaluate(
          `void window.connect(${JSON.stringify({ account: address, now: at, expiresAt })})`,
        );
        const shown = await until(
          page,
          `location.origin === ${JSON.stringify(AUTHORIZER)} && window.shown`,
        );
        assert.equal(typeof shown, 'string');
        return /** @type {string} */ (shown);
      };
      const back = async () => {
        assert.ok(page);
        await until(
          page,
          `location.origin === ${JSON.stringify(DAPP)} && !!window.result`,
          600_000,
        );
        return /** @type {Record<string, unknown>} */ (await page.evaluate('window.result'));
      };

      // 1. The first grant.
      started = Date.now();
      const shown = await connect(now());
      const toConsent = seconds(started);
      t.diagnostic(`consent: ${shown}`);
      assert.match(shown, /^http:\/\/localhost:5281 asks: May withdraw unshielded/);
      const before = await signCounts();
      started = Date.now();
      await page.evaluate('void window.approve()');
      const first = await back();
      const total = seconds(started);
      assert.equal(first.result, 'granted', JSON.stringify(first));
      const counts = await signCounts();
      t.diagnostic(
        `first grant: consent after ${toConsent} s, approve to checked ${total} s ` +
          `(issue ${String(issues[0]?.ms)} ms); prompts dApp ${before.dapp}, owner ${counts.owner}`,
      );
      t.diagnostic(`held: ${JSON.stringify(first)}`);
      assert.deepEqual([before.dapp, counts.owner], [0, 1]);
      assert.deepEqual(
        [first.sealedKeyBytes, first.deviceKeyExtractable, first.signs],
        [60, false, 'jubjub'],
      );
      assert.deepEqual(first.record, {
        active: true,
        unshielded: true,
        perCall: '100',
        cap: '1000',
        expiresAt: String(expiresAt),
      });
      const grantId = fromHex(String(first.grantId)) ?? assert.fail();
      const read = await readGrant({ module, indexer: local.indexer, address }, grantId);
      assert.equal(read?.status, 'live');

      // 2. The user declines.
      await page.navigate(`${DAPP}/`);
      await connect(now());
      await page.evaluate('void window.deny()');
      assert.deepEqual(await back(), { result: 'denied', error: 'access_denied' });

      // 3. A request older than its window stays on the authorizer, with no redirect.
      await page.navigate(`${DAPP}/`);
      const old = await connect(now() - 700);
      assert.equal(old, 'error: invalid_request');
      await sleep(1_000);
      assert.equal(await page.evaluate('location.origin'), AUTHORIZER);

      // 4. A second grant for the same origin revokes the first, then issues.
      await page.navigate(`${DAPP}/`);
      await connect(now());
      const owner = (await signCounts()).owner;
      started = Date.now();
      await page.evaluate('void window.approve()');
      const second = await back();
      assert.equal(second.result, 'granted', JSON.stringify(second));
      t.diagnostic(
        `second grant: ${seconds(started)} s, owner prompts ${(await signCounts()).owner - owner}`,
      );
      assert.deepEqual(issues[1]?.revoked, [toHex(grantId)]);
      assert.equal(
        (await readGrant({ module, indexer: local.indexer, address }, grantId))?.status,
        'revoked',
      );

      // Nothing of the request or the answer reached a server path or a Referer.
      t.diagnostic(
        `${log.length} requests, ${log.filter((l) => l.includes(' /issue ')).length} issues`,
      );
      const fees = local.fees.map((f) => `${f.fee}/${f.paid}`).join(', ');
      t.diagnostic(`chain fee / sponsor paid, specks, every call: ${fees}`);
      for (const line of log) {
        assert.doesNotMatch(line, /request=|proof=|state=|scope_salt=|grant_id=/, line);
      }
      for (const server of servers) assert.equal(server.failure(), undefined);
    } finally {
      await page?.close();
      for (const server of servers) server.close();
      account.kernel.dispose();
    }
  },
);
