import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as httpsServer } from 'node:https';
import { createECDH, createPrivateKey, createHash, createPublicKey } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  checkBrowserGrantRequest,
  fromHex,
  swapPointEndian,
  toHex,
} from '../../packages/core/dist/index.js';
import { issueGrant } from '../../packages/owner/dist/index.js';
import { grantResponseUrl } from '../../packages/protocol/dist/index.js';
import { parseJson } from '../../scripts/json.mjs';
import { addAuthenticator, appBuild } from '../chromium.mjs';
import { ownerGrants } from '../local-node.mjs';

const packages = [
  'core',
  'protocol',
  'connect',
  'contract',
  'adapter-indexer',
  'adapter-broadcast',
  'adapter-prover-remote',
];
export const grantBuild = {
  ...appBuild,
  alias: {
    ...appBuild.alias,
    ...Object.fromEntries(
      packages.map((name) => [
        `@passport-internal/${name}`,
        fileURLToPath(new URL(`../../packages/${name}/dist/index.js`, import.meta.url)),
      ]),
    ),
  },
};

// A test stand-in for the Passport app's authorizer page. It checks the request, shows the scope,
// and on approval asks its server to issue the grant. The server signs through `ownerGet`.
// At `/signin` the owner passkey signs a sign-in for the account that `/account` names.
export const AUTHORIZER_PAGE = `
  import { browserPlatform } from '@passport-internal/adapter-browser';
  import { checkBrowserGrantRequest, p256SignatureFromDer } from '@passport-internal/core';
  import {
    PROTOCOL_VERSION, describeGrantScope, formatSignInMessage, grantResponseUrl, readGrantFragment,
    signInDigest,
  } from '@passport-internal/protocol';
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  const bytes = (h) => Uint8Array.from(h.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  const show = (text) => { document.body.textContent = text; window.shown = text; };
  if (location.pathname === '/signin') {
    const params = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname);
    let ask;
    try { ask = JSON.parse(params.get('signin') ?? ''); } catch { ask = undefined; }
    const redirect = URL.parse(params.get('redirect_uri') ?? '');
    // The answer goes only to the origin that the signed message names.
    if (!ask || !redirect || redirect.origin !== URL.parse(ask.uri ?? '')?.origin || redirect.host !== ask.domain) {
      show('error: invalid_request');
    } else {
      show(ask.domain + ' asks you to sign in');
      const back = (fields) => location.replace(redirect.origin + redirect.pathname + '#' + new URLSearchParams(fields));
      window.signIn = async (name) => {
        const { account, credentialId } = JSON.parse(await (await fetch('/account', { method: 'POST' })).text());
        const fields = { ...ask, account };
        const a = await browserPlatform().webauthn.get({
          rpId: location.hostname, challenge: await signInDigest(fields), allowCredentialIds: [bytes(credentialId)],
        });
        back({ signin: JSON.stringify({
          version: PROTOCOL_VERSION, message: formatSignInMessage(fields), name,
          signature: hex(p256SignatureFromDer(a.signature)), authenticatorData: hex(a.authenticatorData),
          clientDataJSON: hex(a.clientDataJSON),
        }) });
      };
      window.deny = () => back({ error: 'access_denied' });
    }
  } else {
  const sent = readGrantFragment(location.hash);
  history.replaceState(null, '', location.pathname);
  const checked = sent && window.top === window
    ? checkBrowserGrantRequest(sent.request, sent.proof, Math.floor(Date.now() / 1000), document.referrer)
    : { ok: false, error: 'invalid_request' };
  if (!checked.ok || checked.request.aud !== location.origin) {
    show('error: ' + (checked.ok ? 'invalid_request' : checked.error));
  } else {
    const { request } = checked;
    const [grant] = request.grants;
    show(request.client_id + ' asks: ' + describeGrantScope(grant.scope, { timeZone: 'UTC' }).join(' '));
    const platform = browserPlatform();
    window.ownerGet = async (o) => {
      const a = await platform.webauthn.get({
        rpId: o.rpId, challenge: bytes(o.challenge), allowCredentialIds: o.allow.map(bytes),
      });
      return {
        credentialId: hex(a.credentialId), clientDataJSON: hex(a.clientDataJSON),
        authenticatorData: hex(a.authenticatorData), signature: hex(a.signature),
        userVerified: a.userVerified,
      };
    };
    window.approve = async () => {
      const answer = await fetch('/issue', { method: 'POST', body: JSON.stringify({ ...sent, referrer: document.referrer }) });
      if (!answer.ok) return show('error: server_error');
      location.replace(await answer.text());
    };
    window.deny = () => location.replace(grantResponseUrl(request.redirect_uri, {
      state: request.state, iss: location.origin, result: 'denied', error: 'access_denied',
    }));
  }
  }
`;

/**
 * The test dApp. `connect` sends the user to the authorizer. On the way back it strips the
 * fragment and checks the answer against the chain, into `window.result`.
 * @param {{ authorizer: string, module: string, indexerUrl: string, nodeUrl: string }} at
 */
export const dappPage = (at) => `
  import { browserPlatform } from '@passport-internal/adapter-browser';
  import { createIndexer } from '@passport-internal/adapter-indexer';
  import { grantKey, receiveGrant, requestGrant } from '@passport-internal/connect';
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  const platform = browserPlatform();
  const AUTHORIZER = ${JSON.stringify(at.authorizer)};
  window.connect = async ({ account, now, expiresAt }) => {
    const scope = {
      operations: ['withdraw_unshielded'],
      read: false,
      bounds: { color: '00'.repeat(32), perCallCap: 100n, cap: 1000n, maxCoinValue: 100n,
        expiresAt, recipient: null, caller: null },
    };
    const url = await requestGrant({
      platform, origin: location.origin, redirectUri: location.origin + '/cb',
      authorizer: AUTHORIZER, chain: 'midnight:undeployed', account, scope, now,
    });
    location.assign(url);
  };
  if (location.pathname === '/cb') {
    const fragment = location.hash;
    history.replaceState(null, '', location.pathname);
    window.result = (async () => {
      await platform.loadRuntimes();
      const module = await import(${JSON.stringify(at.module)});
      const indexer = createIndexer({
        indexerUrl: ${JSON.stringify(at.indexerUrl)},
        indexerWsUrl: ${JSON.stringify(at.indexerUrl.replace(/^http/, 'ws'))} + '/ws',
        nodeUrl: ${JSON.stringify(at.nodeUrl)},
        http: platform.http,
        pollMs: 500,
      });
      const answer = await receiveGrant(
        { store: platform.store, lock: platform.lock, module, indexer },
        fragment,
      );
      if (answer.result !== 'granted') return answer;
      const { grant } = answer;
      window.held = grant;
      const s = grant.record.scope;
      // The device key was made before the redirect, so this also shows it outlives a page load.
      const device = await platform.deviceKeys.get('grant-keys');
      const challenge = { authNonce: 0n, bind: () => ({ bytes: new Uint8Array(32), grindNonce: 0n }) };
      const signed = await grantKey(platform, grant).sign(challenge);
      return {
        result: 'granted', address: grant.address, grantId: hex(grant.grantId),
        salt: hex(grant.opening.salt), spent: String(grant.opening.spent),
        scopeArguments: grant.opening.scope.length, sealedKeyBytes: grant.sealedKey.length,
        deviceKeyExtractable: device?.extractable, signs: signed.scheme,
        record: { active: grant.record.active, unshielded: s.op_withdraw_unshielded,
          perCall: String(s.per_call_cap), cap: String(s.cap), expiresAt: String(s.expires_at) },
      };
    })().catch((error) => ({ error: String(error), reason: error.reason }));
  }
`;

// A four-digit port gives the ACC its 36-byte origin. Trust only this test's ephemeral key.
export const passportHost = 'passport.localhost.test';
export function passportTls() {
  const pem = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      '-',
      '-days',
      '1',
      '-subj',
      '/CN=' + passportHost,
      '-addext',
      'subjectAltName=DNS:' + passportHost,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  const publicKey = createPublicKey(cert);
  const pin = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  return {
    tls: { key: pem, cert },
    flags: [
      '--host-resolver-rules=MAP ' + passportHost + ' localhost',
      '--ignore-certificate-errors-spki-list=' + pin,
    ],
  };
}

/** @type {Record<string, string>} */
const TYPES = { '.js': 'text/javascript', '.wasm': 'application/wasm' };

/**
 * Serves one origin on `port`: HTML at `pages`, the bundle files, and `routes`. Each request's
 * path and Referer go to `log`.
 * @param {{ port: number, outdir: string, pages: string[], log: string[],
 *   headers?: Record<string, string>, tls?: import('node:https').ServerOptions,
 *   routes?: Record<string, (body: string) => Promise<string>> }} options
 */
export async function serveOrigin({ port, outdir, pages, log, tls, headers = {}, routes = {} }) {
  /** @type {unknown} */
  let failure;
  const server = tls ? httpsServer(tls) : createServer();
  server.on('request', (request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/';
    log.push(`${port} ${request.method} ${request.url} referer=${request.headers.referer ?? ''}`);
    const answer = async () => {
      if (pages.includes(path)) {
        response.writeHead(200, { 'content-type': 'text/html', ...headers });
        return response.end('<!doctype html><body><script type="module" src="/page.js"></script>');
      }
      const route = routes[path];
      if (route) {
        let body = '';
        for await (const chunk of request) body += String(chunk);
        return response.writeHead(200, { 'content-type': 'text/plain' }).end(await route(body));
      }
      try {
        const file = await readFile(join(outdir, path));
        response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'text/plain' }).end(file);
      } catch {
        response.writeHead(404).end();
      }
    };
    answer().catch((/** @type {unknown} */ error) => {
      failure ??= error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((done) => server.listen(port, 'localhost', () => done(undefined)));
  return {
    failure: () => failure,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Polls `expression` in the current document until it is truthy. A navigation in between throws,
 * so each try catches.
 * @param {import('../chromium.mjs').Page} page
 * @param {string} expression
 */
export async function until(page, expression, timeoutMs = 120_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(200)) {
    try {
      const value = await page.evaluate(expression);
      if (value) return value;
    } catch {
      // The document changed under the call. Try again.
    }
  }
  throw new Error(`timed out on ${expression}`);
}

/**
 * Loads the owner's passkey into the page's virtual authenticator, a new one unless
 * `authenticatorId` names one. `signCounts` reads the owner's count and the count of any dApp passkey.
 * @param {import('../chromium.mjs').Page} page
 * @param {Awaited<ReturnType<typeof import('../local-node.mjs').birth>>} account
 * @param {Uint8Array} ownerKey
 * @param {string} [authenticatorId]
 */
export async function ownerCredential(page, account, ownerKey, authenticatorId) {
  authenticatorId ??= await addAuthenticator(page, true);
  const credentialId = fromHex(account.record.passkey?.credentialId ?? '') ?? assert.fail();
  const owner = Buffer.from(credentialId).toString('base64');
  await page.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: {
      credentialId: owner,
      isResidentCredential: true,
      rpId: account.site.rpId,
      privateKey: pkcs8(ownerKey).toString('base64'),
      userHandle: Buffer.from(account.authenticator.lastUserId ?? new Uint8Array(1)).toString(
        'base64',
      ),
      signCount: 0,
    },
  });
  return {
    signCounts: async () => {
      const { credentials } =
        /** @type {{ credentials: { credentialId: string, signCount: number }[] }} */ (
          await page.send('WebAuthn.getCredentials', { authenticatorId })
        );
      return {
        owner: credentials.find((c) => c.credentialId === owner)?.signCount ?? 0,
        dapp: credentials.find((c) => c.credentialId !== owner)?.signCount ?? 0,
      };
    },
  };
}

/** The PKCS #8 DER of a P-256 secret key, as the CDP authenticator takes it. */
function pkcs8(/** @type {Uint8Array} */ secret) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(secret);
  const point = ecdh.getPublicKey();
  const b64 = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString('base64url');
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: b64(secret),
    x: b64(point.subarray(1, 33)),
    y: b64(point.subarray(33)),
  };
  return createPrivateKey({ key: jwk, format: 'jwk' }).export({ format: 'der', type: 'pkcs8' });
}

/**
 * The Node side of the test authorizer at `iss`. The owner's passkey signs in `page()` through
 * its `ownerGet`. The `/issue` route checks the request, issues it, and answers with the
 * redirect. After `close`, an owner signature fails the test.
 * @param {{ local: Awaited<ReturnType<typeof import('../local-node.mjs').openLocal>>,
 *   account: Awaited<ReturnType<typeof import('../local-node.mjs').birth>>,
 *   iss: string, page: () => import('../chromium.mjs').Page | undefined }} at
 */
export function testAuthorizer({ local, account, iss, page }) {
  let closed = false;
  const bridged = {
    create: () => assert.fail('the owner makes no passkey here'),
    get: async (
      /** @type {import('../../packages/core/dist/index.js').WebAuthnGetOptions} */ o,
    ) => {
      const tab = page();
      assert.ok(tab && !closed, 'the owner signs after it closed');
      const options = {
        rpId: o.rpId,
        challenge: toHex(o.challenge),
        allow: (o.allowCredentialIds ?? []).map(toHex),
      };
      const a = /** @type {Record<string, string>} */ (
        await tab.evaluate(`window.ownerGet(${JSON.stringify(options)})`)
      );
      const bytes = (/** @type {string} */ h) => fromHex(h) ?? assert.fail();
      return {
        credentialId: bytes(a.credentialId ?? ''),
        clientDataJSON: bytes(a.clientDataJSON ?? ''),
        authenticatorData: bytes(a.authenticatorData ?? ''),
        signature: bytes(a.signature ?? ''),
        userHandle: undefined,
        prf: undefined,
        userVerified: Boolean(a.userVerified),
      };
    },
  };
  const { site } = account;
  const { input: grants } = ownerGrants(local, {
    ...account,
    site: { ...site, platform: { ...site.platform, webauthn: bridged } },
  });
  const seen = new Set();
  /** @type {{ revoked: string[], ms: number }[]} */
  const issues = [];
  const issue = async (/** @type {string} */ body) => {
    const {
      request: sent,
      proof,
      referrer,
    } = /** @type {{ request: string, proof: string, referrer: string }} */ (parseJson(body));
    const checked = checkBrowserGrantRequest(sent, proof, Math.floor(Date.now() / 1000), referrer);
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    const { request } = checked;
    assert.equal(request.aud, iss);
    assert.equal(request.chain, 'midnight:undeployed');
    assert.ok(!seen.has(request.nonce), 'a replayed nonce');
    seen.add(request.nonce);
    const [grant] = request.grants;
    assert.ok(grant && request.grantee.scheme === 'schnorr_jubjub');
    const publicKey = swapPointEndian(fromHex(request.grantee.pk) ?? assert.fail());
    const from = Date.now();
    const issued = await issueGrant(grants, {
      origin: request.client_id,
      grantee: { scheme: 'jubjub', publicKey },
      scope: grant.scope,
    });
    issues.push({ revoked: issued.revoked.map(toHex), ms: Date.now() - from });
    return grantResponseUrl(request.redirect_uri, {
      state: request.state,
      iss,
      result: 'granted',
      chain: request.chain,
      account: account.address,
      grant_id: toHex(issued.grantId),
      scope_salt: toHex(issued.salt),
      grant,
    });
  };
  return {
    issue,
    issues,
    module: grants.module,
    close: () => {
      closed = true;
    },
  };
}
