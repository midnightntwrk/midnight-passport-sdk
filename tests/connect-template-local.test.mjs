import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { passportWasm } from '../packages/adapter-browser/dist/esbuild.js';
import { checkBrowserGrantRequest, encodePaymentAddress } from '../packages/core/dist/index.js';
import { addAuthenticator, bundle, findChromium, openPage } from './chromium.mjs';
import {
  AUTHORIZER_PAGE,
  passportHost,
  passportTls,
  grantBuild,
  ownerCredential,
  serveOrigin,
  testAuthorizer,
  until,
} from './fixtures/grant-ceremony.mjs';
import { memoryNames } from './fixtures/names.mjs';
import { birth, fundNight, indexed, localSkip, openLocal, NETWORK_ID } from './local-node.mjs';
import { parseJson } from '../scripts/json.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const TEMPLATE = join(root, 'examples/dapp-template');
const DAPP = 'http://localhost:5197';
// The same length as the origin the other ceremony tests use: the build fixes the length.
const PASSPORT = `https://${passportHost}:5198`;
const NAME = 'alice.passport.night';
const bin = findChromium();
const seconds = (/** @type {number} */ ms) => Math.round(ms / 100) / 10;
const text = (/** @type {string} */ id) =>
  `document.getElementById(${JSON.stringify(id)}).textContent`;
const click = (/** @type {string} */ id) =>
  `document.getElementById(${JSON.stringify(id)}).click()`;

/**
 * This network has no name registry, so the template's `./names` module asks the shared fake
 * through the dApp's own dev server. An unknown name answers empty.
 * @param {Map<string, string>} registry name to account
 * @returns {import('vite').Plugin}
 */
const fakeNames = (registry) => ({
  name: 'test-names',
  enforce: 'pre',
  resolveId: (source, importer) =>
    source === './names' && importer?.startsWith(TEMPLATE) ? '\0test-names' : undefined,
  load: (id) =>
    id === '\0test-names'
      ? `export const signInNames = () => ({
          resolve: async (n) => (await fetch('/test-names/resolve?' + new URLSearchParams({ n }))).text(),
          namesOf: async (a) => JSON.parse(await (await fetch('/test-names/of?' + new URLSearchParams({ a }))).text()),
        });`
      : undefined,
  configureServer(server) {
    const names = memoryNames(registry);
    server.middlewares.use('/test-names', (request, response) => {
      const query = new URLSearchParams((request.url ?? '').split('?')[1] ?? '');
      const answer = request.url?.startsWith('/resolve')
        ? names.resolve(query.get('n') ?? '').catch(() => '')
        : names.namesOf(query.get('a') ?? '').then((found) => JSON.stringify(found));
      void answer.then((text) => response.end(text));
    });
  },
});

test(
  'a new user goes from the template dApp to Passport, is onboarded, and comes back with a grant, then signs in',
  { skip: localSkip() || (!bin && 'no Chromium on this machine'), timeout: 3_600_000 },
  async (t) => {
    assert.ok(bin);
    const need = (/** @type {string} */ name) => process.env[name] ?? assert.fail(name);
    const local = await openLocal();
    /** @type {Map<string, string>} */
    const registry = new Map();
    Object.assign(process.env, {
      PASSPORT_ACC_DIR: need('ACC_ARTIFACT_DIR'),
      DAPP_PORT: '5197',
      DAPP_PASSPORT_APP: PASSPORT,
      DAPP_NODE_URL: need('MN_LOCAL_NODE_URL'),
      DAPP_INDEXER_URL: need('MN_LOCAL_INDEXER_URL').replace(/\/api\/v4\/graphql$/, ''),
      DAPP_SPONSOR_URL: need('MN_LOCAL_SPONSOR_URL'),
      DAPP_PROVER_URL: need('MN_LOCAL_PROVER_URL'),
      DAPP_PROVER_OPERATOR: 'Test prover',
    });
    let proofs = 0;
    const dapp = await createServer({
      configFile: join(TEMPLATE, 'vite.config.ts'),
      root: TEMPLATE,
      cacheDir: await mkdtemp(join(tmpdir(), 'mn-template-vite-')),
      logLevel: 'warn',
      plugins: [
        fakeNames(registry),
        {
          name: 'count-prover-requests',
          configureServer(server) {
            server.middlewares.use('/svc/prover', (_request, _response, next) => {
              proofs++;
              next();
            });
          },
        },
      ],
    });
    await dapp.listen();

    const ownerKey = new Uint8Array(randomBytes(32));
    /** @type {import('./chromium.mjs').Page | undefined} */
    let page;
    /** @type {Awaited<ReturnType<typeof birth>> | undefined} */
    let account;
    /** @type {ReturnType<typeof testAuthorizer> | undefined} */
    let owner;
    /** @type {string[]} */
    const log = [];
    const passportBundle = await bundle(AUTHORIZER_PAGE, [passportWasm()], grantBuild);
    const { tls, flags } = passportTls();
    const passport = await serveOrigin({
      port: 5198,
      tls,
      outdir: passportBundle.outdir,
      pages: ['/grant', '/signin'],
      log,
      routes: {
        '/issue': async (body) => {
          const { request, proof, referrer } =
            /** @type {{ request: string, proof: string, referrer: string }} */ (parseJson(body));
          const checked = checkBrowserGrantRequest(
            request,
            proof,
            Math.floor(Date.now() / 1000),
            referrer,
          );
          assert.ok(
            checked.ok && checked.request.account === undefined,
            'the dApp named an account',
          );
          return (owner ?? assert.fail('no account yet')).issue(body);
        },
        '/account': async () =>
          JSON.stringify({
            account: account?.address,
            credentialId: account?.record.passkey?.credentialId,
          }),
      },
    });
    try {
      page = await openPage(bin, `${DAPP}/`, flags);
      const authenticatorId = await addAuthenticator(page, true);
      await until(page, `${text('account')} === 'none'`, 300_000);

      // 1. The user has no account. The dApp asks for a grant and names none.
      let started = Date.now();
      await page.evaluate(click('continue'));
      const shown = await until(
        page,
        `location.origin === ${JSON.stringify(PASSPORT)} && window.shown`,
      );
      assert.equal(typeof shown, 'string');
      assert.match(
        /** @type {string} */ (shown),
        /^http:\/\/localhost:5197 asks: May withdraw unshielded/,
      );
      t.diagnostic(`to Passport: ${seconds(Date.now() - started)} s`);

      // 2. Passport onboards the user in the same visit, then issues the grant.
      started = Date.now();
      account = await birth(local, undefined, {
        at: { rpId: passportHost, origin: PASSPORT },
        secretKey: ownerKey,
      });
      registry.set(NAME, account.address);
      const { signCounts } = await ownerCredential(page, account, ownerKey, authenticatorId);
      owner = testAuthorizer({ local, account, iss: PASSPORT, page: () => page });
      t.diagnostic(`onboarding: ${seconds(Date.now() - started)} s, account ${account.address}`);
      started = Date.now();
      await page.evaluate('void window.approve()');

      // 3. Back in the dApp: the grant is checked on chain, for the account it did not know.
      const grant = await until(
        page,
        `location.origin === ${JSON.stringify(DAPP)} && /^live/.test(${text('grant')}) && ${text('grant')}`,
        600_000,
      );
      assert.equal(grant, 'live, used 0 of 5000000');
      assert.equal(await page.evaluate(text('account')), account.address);
      t.diagnostic(
        `approve to live in the dApp: ${seconds(Date.now() - started)} s, ` +
          `issue ${seconds(owner.issues[0]?.ms ?? 0)} s`,
      );

      // The approved grant already connected the account. Reload without a second approval.
      await page.evaluate('setTimeout(() => location.reload(), 0); void 0');
      await until(
        page,
        `performance.getEntriesByType('navigation')[0].type === 'reload' && /^live/.test(${text('grant')})`,
      );
      assert.equal(await page.evaluate("document.getElementById('continue').hidden"), true);
      assert.equal(owner.issues.length, 1);

      // A separate signed identity assertion is optional.
      await page.evaluate("document.querySelector('summary').click()");
      started = Date.now();
      await page.evaluate(click('sign-in'));
      await until(page, `location.origin === ${JSON.stringify(PASSPORT)} && window.signIn`);
      await page.evaluate(`void window.signIn(${JSON.stringify(NAME)})`);
      const signedIn = await until(
        page,
        `location.origin === ${JSON.stringify(DAPP)} && ${text('account')}.includes('(') && ${text('account')}`,
      );
      assert.equal(signedIn, `${account.address} (${NAME})`);
      t.diagnostic(`sign-in: ${seconds(Date.now() - started)} s`);

      // A second tab changes the signed-in account after this one rendered its grant.
      await page.evaluate(`(async () => {
        const { platform } = await import('/src/passport.ts');
        const { keep, load } = await import('/src/store.ts');
        const account = await load(platform.store, 'dapp/account');
        window.restoreAccount = () => keep(platform.store, 'dapp/account', account);
        await keep(platform.store, 'dapp/account', { account: 'cd'.repeat(32) });
        ${click('pay')};
      })()`);
      await until(
        page,
        `${text('log')}.includes('Review the current account') && ${text('grant')}.includes('sign back')`,
      );
      await page.evaluate('window.restoreAccount()');
      await page.evaluate('setTimeout(() => location.reload(), 0); void 0');
      await until(page, `/^live/.test(${text('grant')})`);

      await t.test(
        'the payment form checks the destination and asks before proving',
        {
          skip: localSkip(['MN_LOCAL_FUNDER_URL']),
        },
        async () => {
          assert.ok(page && account);
          const app = page;
          await fundNight(local, account.address, 1000n);
          const wallet = {
            kind: /** @type {const} */ ('unshielded'),
            address: new Uint8Array(randomBytes(32)),
          };
          const recipient = encodePaymentAddress(wallet, NETWORK_ID);
          await app.evaluate(
            `window.asks = []; window.confirm = message => { window.asks.push(message); return false; }; void 0`,
          );
          /** @param {string} to @param {string} amount @param {string} expected */
          const submit = async (to, amount, expected) => {
            await app.evaluate(`{
            document.getElementById('log').textContent = '';
            document.getElementById('amount').value = ${JSON.stringify(amount)};
            document.getElementById('recipient').value = ${JSON.stringify(to)};
            ${click('pay')};
          }`);
            await until(
              app,
              `!document.getElementById('pay').disabled && ${text('log')}.includes(${JSON.stringify(expected)})`,
              600_000,
            );
          };
          await submit(account.address, '0.000040', 'AddressError (account)');
          await submit(
            encodePaymentAddress(wallet, 'preview'),
            '0.000040',
            'AddressError (network)',
          );
          await submit(recipient, '0.0000001', 'RangeError');
          assert.equal(await app.evaluate('window.asks.length'), 0);
          await submit(recipient, '0.000040', 'did not accept');
          assert.equal(
            await app.evaluate(
              'window.asks.length === 1 && window.asks[0].includes("Test prover")',
            ),
            true,
          );
          assert.equal(proofs, 0);
          await app.evaluate('window.confirm = () => true; void 0');
          await submit(recipient, '0.000040', 'Paid.');
          assert.ok(proofs > 0);
          await indexed(
            local,
            account.address,
            (s) => s.unshielded_balances.lookup(new Uint8Array(32)) === 960n,
          );
          await app.evaluate('setTimeout(() => location.reload(), 0); void 0');
          await until(
            app,
            `performance.getEntriesByType('navigation')[0].type === 'reload' && ${text('grant')} === 'live, used 40 of 5000000'`,
          );
        },
      );

      // Disconnect forgets both records even across reloads.
      await page.evaluate(`window.confirm = () => true; ${click('disconnect')}`);
      await until(page, `${text('log')}.includes('Disconnected.')`);
      await page.evaluate('setTimeout(() => location.reload(), 0); void 0');
      await until(
        page,
        `${text('account')} === 'none' && ${text('grant')} === 'none' && !${text('log')} && document.getElementById('disconnect').hidden`,
      );

      // One owner tap for the grant and one for the sign-in.
      assert.equal((await signCounts()).owner, 2);
      assert.equal(passport.failure(), undefined);
    } finally {
      await page?.close();
      passport.close();
      owner?.close();
      account?.kernel.dispose();
      await dapp.close();
    }
  },
);
