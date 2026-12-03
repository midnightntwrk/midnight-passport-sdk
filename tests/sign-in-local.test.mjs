import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sponsorFees } from '../packages/adapter-broadcast/dist/index.js';
import { createNames } from '../packages/adapter-names/dist/index.js';
import { nodePlatform } from '../packages/adapter-nodejs/dist/index.js';
import { remoteProver } from '../packages/adapter-prover-remote/dist/index.js';
import { verifySignIn } from '../packages/connect/dist/index.js';
import { fromHex, proverDisclosure, storeConsentRecord } from '../packages/core/dist/index.js';
import { createPasskey, passkeyProvider } from '../packages/owner/dist/index.js';
import { fakeAuthenticator } from '../packages/owner/dist-test/fake-webauthn.js';
import { formatSignInMessage, signInDigest } from '../packages/protocol/dist/index.js';
import { memoryNames } from './fixtures/names.mjs';
import { NETWORK_ID, birth, localSkip, openLocal } from './local-node.mjs';

const NAMES_ROOT = process.env.MN_LOCAL_NAMES_ROOT ?? '';
const SPONSOR_ADDRESS = process.env.MN_LOCAL_SPONSOR_ADDRESS ?? '';
const NAMES_KEYS = new URL(
  '../packages/adapter-names/node_modules/@midnames/sdk/dist/managed/',
  import.meta.url,
);
const DAPP = 'https://dapp.example';
const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const nonce = () => Array.from(randomBytes(32), (b) => ALPHANUMERIC[b % 62]).join('');

/**
 * The registry of the network when `MN_LOCAL_NAMES_ROOT` is set, with one new name for `account`.
 * Otherwise one name held in memory, so the account part runs on a node with no registry.
 * @param {Awaited<ReturnType<typeof openLocal>>} local
 * @param {string} account
 */
async function namesFor(local, account) {
  if (NAMES_ROOT === '') {
    const name = 'alice.passport.night';
    return { name, names: memoryNames(new Map([[name, account]])) };
  }
  const platform = nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-names-')) });
  const read = async (/** @type {string} */ path) =>
    new Uint8Array(await readFile(new URL(path, NAMES_KEYS)));
  const indexerUrl = process.env.MN_LOCAL_INDEXER_URL ?? '';
  const names = createNames({
    networkId: NETWORK_ID,
    indexerUrl,
    indexerWsUrl: `${indexerUrl.replace(/^http/, 'ws')}/ws`,
    rootResolver: NAMES_ROOT,
    parent: 'passport.night',
    write: {
      prover: remoteProver({
        url: process.env.MN_LOCAL_PROVER_URL ?? '',
        platform,
        verifierKey: ({ circuitId }) => read(`keys/${circuitId}.verifier`),
        consent: {
          disclosure: proverDisclosure('Local key proxy'),
          ask: async () => 'accepted',
          record: storeConsentRecord(platform.store, 'local/prover-consent'),
        },
        defaultTimeoutMs: 600_000,
      }),
      fees: sponsorFees({
        url: process.env.MN_LOCAL_SPONSOR_URL ?? '',
        platform,
        requestTimeoutMs: 180_000,
      }),
      broadcast: local.broadcast,
      read,
      sponsorAddress: SPONSOR_ADDRESS,
      payout: SPONSOR_ADDRESS,
    },
  });
  const label = `signin-${randomBytes(4).toString('hex')}`;
  const { fullName } = await names.register(label, account);
  return { name: fullName, names };
}

test(
  'a dApp verifies a sign-in by a device passkey of a live account and gets the account and its name',
  { skip: localSkip(), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const { address, record, site } = await birth(local, undefined, { grants: false });
    const { name, names } = await namesFor(local, address);
    const passkey = record.passkey ?? assert.fail('no passkey');
    const device = passkeyProvider({
      ...site,
      credentialId: fromHex(passkey.credentialId) ?? assert.fail(),
      publicKey: fromHex(passkey.publicKey) ?? assert.fail(),
    });
    const issued = new Set();
    const verifier = {
      names,
      indexer: local.indexer,
      readFor: () => local.read,
      module: local.acc,
      useNonce: async (/** @type {string} */ n) => issued.delete(n),
    };
    const issue = () => {
      const n = nonce();
      issued.add(n);
      return n;
    };
    const at = Date.now();
    const signInSite = {
      origin: DAPP,
      chainId: `midnight:${NETWORK_ID}`,
      now: at,
      toleranceMs: 60_000,
      passport: { rpId: site.rpId, origin: site.origin },
    };
    const message = (/** @type {string} */ account) => ({
      domain: 'dapp.example',
      account,
      uri: `${DAPP}/login`,
      chainId: signInSite.chainId,
      nonce: issue(),
      issuedAt: new Date(at).toISOString(),
      expirationTime: new Date(at + 300_000).toISOString(),
    });
    const signed = async (/** @type {ReturnType<typeof message>} */ fields, signer = device) => {
      const assertion = await signer.sign(await signInDigest(fields));
      if (assertion.scheme !== 'p256') assert.fail('a passkey signs with p256');
      const text = formatSignInMessage(fields);
      return { signIn: { version: { major: 2, minor: 0 }, message: text, name }, assertion };
    };
    const verify = (/** @type {Awaited<ReturnType<typeof signed>>} */ s) =>
      verifySignIn(verifier, s.signIn, s.assertion, signInSite);

    const good = await signed(message(address));
    t.diagnostic(`account ${address}, name ${name}`);
    assert.deepEqual(await verify(good), { ok: true, account: address, name });
    assert.deepEqual(await verify(good), { ok: false, reason: 'replay' });

    const other = await signed(message(address));
    const swapped = { signIn: other.signIn, assertion: good.assertion };
    assert.deepEqual(await verify(swapped), { ok: false, reason: 'signature' });

    // A passkey on the same site that the account never enrolled. The fake signs with one key
    // for each authenticator, so the stranger needs its own.
    const strangerSite = {
      ...site,
      platform: { ...site.platform, webauthn: fakeAuthenticator(randomBytes(32)).webauthn },
    };
    const { passkey: stranger } = await createPasskey({
      ...strangerSite,
      user: { name: 'stranger', displayName: 'Stranger' },
      userId: randomBytes(32),
    });
    const strangerSigner = passkeyProvider({ ...strangerSite, ...stranger });
    const notDevice = await signed(message(address), strangerSigner);
    assert.deepEqual(await verify(notDevice), { ok: false, reason: 'not-a-device' });

    // The name points to the account, but the account does not own it.
    const disowned = {
      ...verifier,
      names: { resolve: names.resolve.bind(names), namesOf: async () => [] },
    };
    const owned = await signed(message(address));
    assert.deepEqual(await verifySignIn(disowned, owned.signIn, owned.assertion, signInSite), {
      ok: false,
      reason: 'name',
    });
    const free = await signed(message(address));
    const unregistered = {
      ...free.signIn,
      name: `free-${randomBytes(6).toString('hex')}.passport.night`,
    };
    assert.deepEqual(await verify({ ...free, signIn: unregistered }), {
      ok: false,
      reason: 'name',
    });

    const elsewhere = await signed(message('ab'.repeat(32)));
    assert.deepEqual(await verify(elsewhere), { ok: false, reason: 'name' });
  },
);
