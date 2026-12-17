import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nodeBroadcast, sponsorFees } from '../packages/adapter-broadcast/dist/index.js';
import { createIndexer } from '../packages/adapter-indexer/dist/index.js';
import { nodePlatform } from '../packages/adapter-nodejs/dist/index.js';
import { remoteProver } from '../packages/adapter-prover-remote/dist/index.js';
import { MANIFEST_FILE, openAccArtifact } from '../packages/contract/dist/index.js';
import { buildDeposit, buildOwnerCall, requireDeposited } from '../packages/core/dist/chain.js';
import {
  createSender,
  fromHex,
  proverDisclosure,
  storeConsentRecord,
  webauthnPolicy,
} from '../packages/core/dist/index.js';
import {
  createWavePrice,
  grantSpendCircuits,
  Kernel,
  passkeySigner,
  planBirth,
  prepareSignedBirth,
  registerPasskey,
  runBirth,
  signedActivationCall,
} from '../packages/owner/dist/index.js';
import { memoryDeviceKeys } from '../packages/owner/dist-test/fake-chain.js';
import { fakeAuthenticator, site as fakeSite } from '../packages/owner/dist-test/fake-webauthn.js';

/**
 * @typedef {typeof import('../packages/owner/node_modules/@midnightntwrk/ledger-v9/ledger-v9.js')} Ledger
 * @typedef {import('../packages/core/dist/index.js').ContractAddress} ContractAddress
 * @typedef {import('../packages/core/dist/index.js').TransactionStatus} TransactionStatus
 * @typedef {import('../packages/owner/dist/index.js').DeployProgress} DeployProgress
 * @typedef {{
 *   booted: boolean,
 *   auth_nonce: bigint,
 *   device_epoch: bigint,
 *   devices: { member(entry: Uint8Array): boolean },
 *   unshielded_balances: { member(color: Uint8Array): boolean, lookup(color: Uint8Array): bigint },
 * }} AccountState
 * @typedef {{
 *   Contract: new (witnesses: object) => import('../packages/owner/dist/index.js').AccBirthModule['contract'],
 *   pureCircuits: import('../packages/owner/dist/index.js').AccLookupModule['pureCircuits'] &
 *     import('../packages/owner/dist/index.js').AccSignedBirthModule['pureCircuits'] &
 *     import('../packages/owner/dist/index.js').SignedActivationOptions['circuits'] &
 *     import('../packages/owner/dist/index.js').AccK256Module['pureCircuits'] &
 *     import('../packages/owner/dist/index.js').AccGrantModule['pureCircuits'],
 *   ledger(data: unknown): AccountState & { enc_key: Uint8Array },
 * }} AccModule
 */

const env = {
  MN_LOCAL_NODE_URL: process.env.MN_LOCAL_NODE_URL ?? '',
  MN_LOCAL_INDEXER_URL: process.env.MN_LOCAL_INDEXER_URL ?? '',
  MN_LOCAL_SPONSOR_URL: process.env.MN_LOCAL_SPONSOR_URL ?? '',
  MN_LOCAL_PROVER_URL: process.env.MN_LOCAL_PROVER_URL ?? '',
  ACC_ARTIFACT_DIR: process.env.ACC_ARTIFACT_DIR ?? '',
  MN_LOCAL_FUNDER_URL: process.env.MN_LOCAL_FUNDER_URL ?? '',
};

/**
 * `false` when every variable is set. `MN_LOCAL_FUNDER_URL` is a sponsor endpoint that also
 * balances tokens, so a test deposit costs the test no wallet of its own.
 * @param {(keyof typeof env)[]} [extra]
 * @returns {string | false}
 */
export function localSkip(extra = []) {
  const names = /** @type {(keyof typeof env)[]} */ ([
    'MN_LOCAL_NODE_URL',
    'MN_LOCAL_INDEXER_URL',
    'MN_LOCAL_SPONSOR_URL',
    'MN_LOCAL_PROVER_URL',
    'ACC_ARTIFACT_DIR',
    ...extra,
  ]);
  const missing = names.filter((name) => env[name] === '');
  return missing.length > 0 && `set ${missing.join(', ')}`;
}

export const NETWORK_ID = 'undeployed';
const NO_COIN = {
  held_coin: () => {
    throw new Error('This call reads no coin.');
  },
};
const TIMEOUT_MS = 300_000;
const root = fileURLToPath(new URL('..', import.meta.url));

/** @param {Uint8Array} bytes */
export const hex = (bytes) => Buffer.from(bytes).toString('hex');
/** @param {string} path @returns {Promise<unknown>} */
const importFile = (path) => import(pathToFileURL(path).href);
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The DUST that a paid transaction spends, and the fee that the chain asks, in specks. The
 * sponsor pays a margin over the fee.
 * @param {Ledger} ledger
 * @param {Uint8Array} bytes
 * @param {Uint8Array} params
 */
export function dustOf(ledger, bytes, params) {
  const tx = ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);
  let paid = 0n;
  for (const intent of tx.intents?.values() ?? []) {
    for (const spend of intent.dustActions?.spends ?? []) paid += spend.vFee;
  }
  return { paid, fee: tx.fees(ledger.LedgerParameters.deserialize(params)) };
}

/** Loads the pinned build and wires the SDK's adapters to the local services. */
export async function openLocal() {
  // The root lists no ledger, so it resolves as the owner package resolves it.
  const fromOwner = createRequire(join(root, 'packages/owner/package.json'));
  const ledger = /** @type {Ledger} */ (
    await importFile(fromOwner.resolve('@midnightntwrk/ledger-v9'))
  );
  const manifest = await readFile(join(root, 'packages/contract/generated/passport-manifest.json'));
  /** @param {string} path */
  const read = async (path) =>
    path === MANIFEST_FILE
      ? new Uint8Array(manifest)
      : new Uint8Array(await readFile(join(env.ACC_ARTIFACT_DIR, path)));
  const artifact = await openAccArtifact(read);
  // A copy under the root resolves compact-runtime from the workspace.
  const cache = join(root, 'node_modules/.cache/mn-passport-local');
  await mkdir(cache, { recursive: true });
  const copy = join(cache, `acc-${artifact.binding.manifestHash.slice(0, 16)}.js`);
  // Test files run at the same time, so another process may import the copy mid-write.
  const part = `${copy}.${process.pid}`;
  await writeFile(part, await artifact.read('contract/index.js'));
  await rename(part, copy);
  const acc = /** @type {AccModule} */ (await importFile(copy));
  const runtime = await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');

  const platform = nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-local-')) });
  const indexer = createIndexer({
    indexerUrl: env.MN_LOCAL_INDEXER_URL,
    indexerWsUrl: `${env.MN_LOCAL_INDEXER_URL.replace(/^http/, 'ws')}/ws`,
    nodeUrl: env.MN_LOCAL_NODE_URL,
    http: platform.http,
    pollMs: 500,
  });
  /** @type {{ paid: bigint, fee: bigint }[]} */
  const fees = [];
  const sponsor = sponsorFees({
    url: env.MN_LOCAL_SPONSOR_URL,
    platform,
    requestTimeoutMs: 180_000,
  });
  const broadcast = nodeBroadcast({ url: env.MN_LOCAL_NODE_URL, platform, indexer, pollMs: 500 });
  const sender = createSender({
    fees: {
      pay: async (tx, options) => {
        const paid = await sponsor.pay(tx, options);
        fees.push(dustOf(ledger, paid.bytes, (await indexer.ledgerParameters()).bytes));
        return paid;
      },
    },
    broadcast,
    indexer,
  });
  /** @param {string} circuit */
  const verifierKey = (circuit) => artifact.read(`keys/${circuit}.verifier`);
  const prover = remoteProver({
    url: env.MN_LOCAL_PROVER_URL,
    platform,
    verifierKey: ({ circuitId }) => verifierKey(circuitId),
    consent: {
      disclosure: proverDisclosure('Local key proxy'),
      ask: async () => 'accepted',
      record: storeConsentRecord(platform.store, 'local/prover-consent'),
    },
    defaultTimeoutMs: 600_000,
  });
  /** @param {Uint8Array} bytes */
  const stateOf = (bytes) => acc.ledger(runtime.ContractState.deserialize(bytes).data);
  return {
    ledger,
    artifact,
    read,
    acc,
    indexer,
    broadcast,
    sender,
    prover,
    verifierKey,
    stateOf,
    fees,
  };
}

/** @typedef {Awaited<ReturnType<typeof openLocal>>} Local */

/**
 * Waits until the indexer's state of `address` passes `ready`.
 * @param {Local} local
 * @param {ContractAddress} address
 * @param {(state: AccountState, inputs: import('../packages/core/dist/index.js').CallInputs) => boolean} ready
 */
export async function indexed(local, address, ready) {
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(500)) {
    const inputs = await local.indexer.callInputs(address);
    if (inputs !== undefined && ready(local.stateOf(inputs.state.bytes), inputs)) return inputs;
  }
  throw new Error(`the indexer never showed the wanted state of ${address}`);
}

/** The hash of block 0, which the boot of a mode 1 account commits to. */
async function genesisHash() {
  const answer = await fetch(env.MN_LOCAL_NODE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'chain_getBlockHash', params: [0] }),
  });
  const { result } = /** @type {{ result: string }} */ (await answer.json());
  return new Uint8Array(Buffer.from(result.replace(/^0x/, ''), 'hex'));
}

/**
 * Runs one full mode 1 birth with a fake passkey. Each account has its own store, as each device
 * holds one account. With `grants: false`, the account is born with no grant-spend set.
 * @param {Local} local
 * @param {(progress: DeployProgress) => void} [onProgress]
 * @param {{ grants?: boolean, update?: string[], at?: { rpId: string, origin: string },
 *   secretKey?: Uint8Array<ArrayBuffer> }} [options] `update`: circuits that one more update wave adds. `at`:
 *   the passkey's site. `secretKey`: the passkey's P-256 key, to load it in a browser later.
 */
export async function birth(
  local,
  onProgress,
  { grants = true, update = [], at = fakeSite, secretKey = new Uint8Array(randomBytes(32)) } = {},
) {
  const { ledger, artifact, acc, verifierKey } = local;
  const { manifest } = artifact;
  const { authenticator, webauthn } = fakeAuthenticator(secretKey, at);
  authenticator.prfAtCreate = true;
  const platform = {
    ...nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-local-')) }),
    webauthn,
  };
  const { store } = platform;
  const deviceKeys = memoryDeviceKeys();
  const site = {
    platform,
    rpId: at.rpId,
    origin: at.origin,
    originLength: manifest.originLength,
    rpName: 'Passport',
    user: { name: 'local', displayName: 'Local' },
  };
  const params = await local.indexer.ledgerParameters();
  const keys = new Map();
  const grantSpend = grantSpendCircuits(manifest);
  const circuits = [
    ...manifest.circuits.shared,
    ...manifest.circuits.p256,
    ...grantSpend,
    ...update,
  ];
  for (const circuit of circuits) {
    keys.set(circuit, await verifierKey(circuit));
  }
  const price = createWavePrice(ledger, {
    ledgerParameters: params.bytes,
    networkId: NETWORK_ID,
    verifierKeys: keys,
  });
  const full = planBirth({ manifest, price });
  // The grant-spend set has updates of its own.
  const base = grants
    ? full
    : { ...full, updates: full.updates.filter((w) => !w.some((c) => grantSpend.includes(c))) };
  const plan = update.length > 0 ? { ...base, updates: [...base.updates, update] } : base;
  const kernel = new Kernel();
  const born = await prepareSignedBirth({
    ledger,
    kernel,
    module: { contract: new acc.Contract(NO_COIN), pureCircuits: acc.pureCircuits },
    plan,
    verifierKey,
    networkId: NETWORK_ID,
    network: { genesisHash: await genesisHash() },
    allowUnregistered: true,
    site,
    deviceKeys,
    randomBytes: (n) => randomBytes(n),
  });
  try {
    const record = await runBirth(born.record, {
      ledger,
      store,
      sender: local.sender,
      prover: local.prover,
      indexer: local.indexer,
      authority: born.authority,
      booted: (bytes) => local.stateOf(bytes).booted,
      activate: signedActivationCall({
        artifact,
        contract: acc.Contract,
        networkId: NETWORK_ID,
        circuits: acc.pureCircuits,
        temporary: born.temporary,
        site,
      }),
      register: async (start) =>
        (
          await registerPasskey({
            record: start,
            circuits: acc.pureCircuits,
            store,
            deviceKeys,
            site,
          })
        ).record,
      deviceKeys,
      verifierKey,
      timeoutMs: TIMEOUT_MS,
      sleep,
      ...(onProgress ? { onProgress } : {}),
    });
    const { address } = record;
    return {
      record,
      plan,
      price,
      kernel,
      viewing: born.viewing,
      address,
      store,
      site,
      deviceKeys,
      authenticator,
    };
  } finally {
    born.authority.dispose();
    born.temporary.dispose();
  }
}

/** @typedef {Awaited<ReturnType<typeof birth>>} Account */

/**
 * The account's passkey in a later session: the PRF of one sign-in opens the authority wrap.
 * @param {Pick<Account, 'record' | 'site'>} account
 * @returns {import('../packages/owner/dist/index.js').SessionPasskey}
 */
export function sessionPasskey({ record, site }) {
  const credentialId = fromHex(record.passkey?.credentialId ?? '');
  if (credentialId === undefined || credentialId.length === 0) throw new Error('no passkey');
  return {
    readPrf: async ({ first }) => {
      if (first === undefined) throw new Error('the authority needs the first input');
      const answer = await site.platform.webauthn.get({
        rpId: site.rpId,
        challenge: site.platform.randomBytes(32),
        allowCredentialIds: [credentialId],
        prf: { first },
      });
      const out = answer.prf?.first;
      return { ...(out && { first: out }), userVerified: answer.userVerified };
    },
  };
}

/**
 * Pays `proven` through `MN_LOCAL_FUNDER_URL`, whose tokens balance a test deposit, and follows it
 * to `final`. The SDK's sponsor adapter refuses such an answer, because the funder adds inputs.
 * @param {Local} local
 * @param {import('../packages/core/dist/index.js').ProvenTransaction} proven
 */
export async function fund(local, proven) {
  const answer = await fetch(env.MN_LOCAL_FUNDER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provenTx: hex(proven.bytes) }),
  });
  if (!answer.ok) throw new Error(`the funder answered ${answer.status}`);
  const { tx } = /** @type {{ tx: string }} */ (await answer.json());
  const bytes = new Uint8Array(Buffer.from(tx, 'hex'));
  const id = local.ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes)
    .identifiers()
    .at(-1);
  if (id === undefined) throw new Error('the funded transaction has no identifier');
  return local.broadcast.submit(
    { stage: 'paid', bytes, id, submitBy: Date.now() + 50_000 },
    { until: 'final', timeoutMs: TIMEOUT_MS },
  );
}

/**
 * Funds a new account and waits for the opening balance.
 * @param {Local} local
 * @param {ContractAddress} address
 * @param {bigint} amount
 */
export async function fundNight(local, address, amount) {
  const color = new Uint8Array(32);
  const deposit = await buildDeposit({
    artifact: local.artifact,
    contract: local.acc.Contract,
    ledger: local.acc.ledger,
    indexer: local.indexer,
    address,
    deposit: { kind: 'unshielded', color, amount },
    coinPublicKey: '00'.repeat(32),
    encryptionPublicKey: '00'.repeat(32),
    networkId: NETWORK_ID,
    ttlSeconds: 600,
  });
  requireDeposited(
    await fund(local, await local.prover.prove(deposit.transaction, ['deposit_unshielded'])),
  );
  await indexed(
    local,
    address,
    ({ unshielded_balances }) =>
      unshielded_balances.member(color) && unshielded_balances.lookup(color) === amount,
  );
}

/**
 * The owner's grant calls on `account`, signed by its passkey. `store` holds the origin index;
 * the account's own store by default.
 * @param {Local} local
 * @param {Account} account
 * @param {import('../packages/core/dist/index.js').LocalStore} [store]
 */
export function ownerGrants(local, account, store = account.store) {
  const { address, record, site } = account;
  const credentialId = fromHex(record.passkey?.credentialId ?? '');
  const publicKey = fromHex(record.passkey?.publicKey ?? '');
  if (!credentialId?.length || !publicKey?.length) throw new Error('no passkey');
  const signer = passkeySigner({ ...site, credentialId, publicKey, module: local.acc });
  /** @type {import('../packages/owner/dist/index.js').GrantsInput} */
  const input = {
    module: local.acc,
    address,
    local: store,
    indexer: local.indexer,
    build: (call, options) =>
      buildOwnerCall(
        {
          artifact: local.artifact,
          contract: local.acc.Contract,
          ledger: local.acc.ledger,
          indexer: local.indexer,
          address,
          signer,
          networkId: NETWORK_ID,
          ttlSeconds: 600,
          options,
        },
        call,
      ),
    prover: local.prover,
    sender: local.sender,
    originLength: local.artifact.manifest.originLength,
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
    timeoutMs: TIMEOUT_MS,
    sleep,
  };
  return { input, rpIdHash: webauthnPolicy(site.rpId, site.origin).rpIdHash };
}

/** A fresh grantee passkey on the account's own site. */
export function granteePasskey() {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
    format: 'jwk',
  });
  const coordinate = (/** @type {string | undefined} */ c) => Buffer.from(c ?? '', 'base64url');
  return /** @type {const} */ ({
    scheme: 'p256',
    publicKey: new Uint8Array([...coordinate(jwk.x), ...coordinate(jwk.y)]),
  });
}
