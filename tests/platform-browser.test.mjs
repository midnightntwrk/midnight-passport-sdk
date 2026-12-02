import assert from 'node:assert/strict';
import { addAuthenticator, browserTest, runPage } from './chromium.mjs';

/**
 * Runs `body` as an async function in a page, and gives its value. The page bundle resolves
 * from the adapter's dist folder.
 * @param {string} bin
 * @param {string} body
 * @param {Parameters<typeof runPage>[2]} [options]
 */
async function inPage(bin, body, options = {}) {
  const page = `
    import { browserPlatform } from './index.js';
    import { platformContract } from '../../dev/dist/index.js';
    import { platformCases } from '../../../tests/platform-cases.mjs';
    window.run = async () => { ${body} };
  `;
  const { value, errors } = await runPage(bin, page, { ...options, expression: 'window.run()' });
  assert.deepEqual(errors, []);
  return value;
}

// The contract's WebAuthn case uses the RP ID example.test. A synchronous request makes the
// authenticator change before the prompt starts.
const CONTRACT = `
  const post = (path) => {
    const request = new XMLHttpRequest();
    request.open('POST', path, false);
    request.send();
  };
  let made = 0;
  const make = async () => {
    post('/verify');
    return {
      platform: browserPlatform({ namespace: 'mn-passport-contract-' + made++ }),
      okUrl: location.origin + '/ok',
      notFoundUrl: location.origin + '/missing',
      redirectUrl: location.origin + '/moved',
      pendingUrl: location.origin + '/pending',
      dismissNextPrompt: () => post('/dismiss'),
    };
  };
  const results = [];
  for (const c of [...platformContract(make), ...platformCases(make)]) {
    results.push(await c.run().then(() => ({ name: c.name }), (e) => ({ name: c.name, error: String(e?.stack ?? e) })));
  }
  return results;
`;

browserTest('browserPlatform passes the Platform contract in Chromium', async (bin, t) => {
  let authenticatorId = '';
  /** @param {import('./chromium.mjs').Page} page @param {boolean} verified */
  const setVerified = async (page, verified) => {
    await page.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: verified });
  };
  const value = await inPage(bin, CONTRACT, {
    host: 'example.test',
    async before(page) {
      authenticatorId = await addAuthenticator(page, true);
    },
    // A user who does not verify ends the prompt the way a dismissal does.
    routes: {
      '/dismiss': (page) => setVerified(page, false),
      '/verify': (page) => setVerified(page, true),
    },
  });
  const results = /** @type {{ name: string, error?: string }[]} */ (value);
  assert.ok(results.length > 0, 'the page ran no case');
  for (const { name, error } of results) {
    await t.test(name, () => assert.equal(error, undefined));
  }
});

browserTest(
  'wipe removes the database with a second connection open, and the store keeps only the bytes of a view',
  async (bin) => {
    const value = await inPage(
      bin,
      `
      const { store } = browserPlatform({ namespace: 'app' });
      await store.set('a', new Uint8Array(1000).fill(7).subarray(0, 4));
      const bytes = (await store.get('a')).buffer.byteLength;
      await browserPlatform({ namespace: 'app' }).store.keys();
      await store.wipe();
      return { bytes, databases: (await indexedDB.databases()).map((d) => d.name) };
    `,
    );
    assert.deepEqual(value, { bytes: 4, databases: [] });
  },
);

browserTest('http sends no cookie and no referrer', async (bin) => {
  const value = await inPage(
    bin,
    `
    const { http } = browserPlatform();
    document.cookie = 'session=s1';
    const text = async (path) =>
      new TextDecoder().decode((await http({ url: location.origin + path, method: 'GET' })).body);
    return { cookie: await text('/cookie'), referer: await text('/referer'), page: document.cookie };
  `,
  );
  assert.deepEqual(value, { cookie: '', referer: '', page: 'session=s1' });
});

browserTest('a wipe that an outside connection blocks times out', async (bin) => {
  const value = await inPage(
    bin,
    `
    const { store } = browserPlatform();
    await store.set('a', new Uint8Array([1]));
    await new Promise((done) => (indexedDB.open('mn-passport').onsuccess = done));
    return store.wipe().then(() => 'resolved', (e) => e._tag);
  `,
  );
  assert.equal(value, 'TimeoutError');
});

browserTest(
  'a device key cannot leave Web Crypto, outlives a reload, and goes with a wipe; a version 1 store keeps its entries',
  async (bin) => {
    const value = await inPage(
      bin,
      `
      const old = await new Promise((done) => {
        const request = indexedDB.open('keys', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('entries').put(Uint8Array.of(4), 'a');
        request.onsuccess = () => done(request.result);
      });
      old.close();
      const { store, deviceKeys } = browserPlatform({ namespace: 'keys' });
      const kept = Array.from((await store.get('a')) ?? []);
      const key = await deviceKeys.create('k');
      const iv = new Uint8Array(12);
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Uint8Array.of(1, 2));
      const exported = await crypto.subtle.exportKey('raw', key).then(() => 'exported', () => 'refused');
      const again = await browserPlatform({ namespace: 'keys' }).deviceKeys.get('k');
      const opened = Array.from(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, again, sealed)));
      await deviceKeys.delete('k');
      const deleted = await deviceKeys.get('k');
      await deviceKeys.create('w');
      await store.wipe();
      const wiped = await browserPlatform({ namespace: 'keys' }).deviceKeys.get('w');
      return { kept, exported, opened, deleted: deleted === undefined, wiped: wiped === undefined };
    `,
    );
    assert.deepEqual(value, {
      kept: [4],
      exported: 'refused',
      opened: [1, 2],
      deleted: true,
      wiped: true,
    });
  },
);
