import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { addAuthenticator, appBuild, browserTest, runPage } from './chromium.mjs';

const SITE = `
  import { browserPlatform } from '@midnight-ntwrk/mn-passport-adapter-browser';
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  const bytes = (h) => Uint8Array.from(h.match(/../g), (pair) => parseInt(pair, 16));
  const platform = browserPlatform();
  let prompts = 0;
  const webauthn = {
    create: (options) => (prompts++, platform.webauthn.create(options)),
    get: (options) => (prompts++, platform.webauthn.get(options)),
  };
  const origin = location.origin;
  const site = { platform: { ...platform, webauthn }, rpId: 'localhost', origin, originLength: origin.length };
`;

const FIRST = `${SITE}
  import { createPasskey } from '@midnight-ntwrk/mn-passport-owner';
  window.run = async (address) => {
    const user = { name: 'u', displayName: 'U' };
    const { passkey } = await createPasskey({ ...site, rpName: 'Test', user, userId: bytes(address) });
    await fetch('/export');
    return hex(passkey.publicKey);
  };
`;

// The chain is a stand-in: an account whose one device entry holds the key of the first profile.
const SECOND = `${SITE}
  import { VERIFIER_KEY_HEX } from '../packages/owner/dist-test/fixtures/verifier-key.js';
  window.run = async (address, enrolled) => {
    await platform.loadRuntimes();
    const ledger = await import('@midnightntwrk/ledger-v9');
    const { findAccountWith } = await import('../packages/owner/dist/find-account.js');
    const state = new ledger.ContractState();
    const op = new ledger.ContractOperation();
    op.verifierKey = bytes(VERIFIER_KEY_HEX);
    state.setOperation('add_device_with_p256', op);
    const entry = (self, pk, _policy, epoch, counter) =>
      new TextEncoder().encode([hex(self.bytes), pk.x, pk.y, epoch, counter].join(':'));
    const listed = hex(entry({ bytes: bytes(address) }, {
      x: BigInt('0x' + enrolled.slice(0, 64)), y: BigInt('0x' + enrolled.slice(64)),
    }, undefined, 0n, 0n));
    const module = {
      ledger: () => ({ booted: true, device_epoch: 0n, auth_nonce: 0n,
        devices: { member: (e) => hex(e) === listed } }),
      pureCircuits: { derive_device_entry_with_p256: entry },
    };
    const block = { height: 1, hash: '00'.repeat(32) };
    const indexer = { contractState: async (a) => (a === address ? { address: a, bytes: state.serialize(), block } : undefined) };
    const identify = async () => ({ arms: { shared: 'absent', jubjub: 'absent', k256: 'absent', p256: 'complete' } });
    const found = await findAccountWith({ site, indexer, module }, identify);
    const keys = await platform.store.keys();
    return { state: found.state, address: found.address, key: found.passkey && hex(found.passkey.publicKey), prompts, keys };
  };
`;

browserTest(
  'a fresh browser profile with a synced passkey finds its account with one prompt',
  async (bin) => {
    const address = randomBytes(32).toString('hex');
    /** @type {string} */
    let authenticator = '';
    /** @type {unknown} */
    let credential;
    const first = await runPage(bin, FIRST, {
      build: appBuild,
      before: async (page) => {
        authenticator = await addAuthenticator(page, true);
      },
      routes: {
        '/export': async (page) => {
          const { credentials } = /** @type {{ credentials: unknown[] }} */ (
            await page.send('WebAuthn.getCredentials', { authenticatorId: authenticator })
          );
          assert.equal(credentials.length, 1);
          credential = credentials[0];
        },
      },
      expression: `window.run(${JSON.stringify(address)})`,
    });
    assert.deepEqual(first.errors, []);
    assert.ok(credential, 'the first profile exported no passkey');
    const enrolled = String(first.value);

    // `runPage` opens each page in a new profile, so the second one starts empty.
    const second = await runPage(bin, SECOND, {
      build: appBuild,
      before: async (page) => {
        const authenticatorId = await addAuthenticator(page, true);
        await page.send('WebAuthn.addCredential', { authenticatorId, credential });
      },
      expression: `window.run(${JSON.stringify(address)}, ${JSON.stringify(enrolled)})`,
    });
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.value, {
      state: 'found',
      address,
      key: enrolled,
      prompts: 1,
      keys: [],
    });
  },
);
