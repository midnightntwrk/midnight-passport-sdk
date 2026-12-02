import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nodeBroadcast, sponsorFees } from '../packages/adapter-broadcast/dist/index.js';
import { createIndexer } from '../packages/adapter-indexer/dist/index.js';
import { nodePlatform } from '../packages/adapter-nodejs/dist/index.js';
import { remoteProver } from '../packages/adapter-prover-remote/dist/index.js';
import { MANIFEST_FILE, openAccArtifact } from '../packages/contract/dist/index.js';
import {
  createSender,
  deviceChallenge,
  p256AuthArgument,
  proverDisclosure,
  storeConsentRecord,
  webauthnPolicy,
} from '../packages/core/dist/index.js';
import { buildAccCall } from '../packages/core/dist/chain.js';
import { createSoftwareP256Provider } from '../packages/dev/dist/index.js';
import {
  activationCall,
  createWavePrice,
  Kernel,
  liveUseCounter,
  planBirth,
  prepareBirth,
  runBirth,
} from '../packages/owner/dist/index.js';

/**
 * @typedef {typeof import('../packages/owner/node_modules/@midnightntwrk/ledger-v9/ledger-v9.js')} Ledger
 * @typedef {import('../packages/core/dist/index.js').ContractAddress} ContractAddress
 * @typedef {import('../packages/core/dist/index.js').TransactionStatus} TransactionStatus
 * @typedef {import('../packages/owner/dist/index.js').BirthRecord} BirthRecord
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
 *   pureCircuits: import('../packages/owner/dist/index.js').AccBirthModule['pureCircuits'] &
 *     import('../packages/owner/dist/index.js').AccLookupModule['pureCircuits'] &
 *     import('../packages/owner/dist/index.js').AccSignedBirthModule['pureCircuits'] &
 *     import('../packages/owner/dist/index.js').SignedActivationOptions['circuits'],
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
// The pinned build accepts only an origin of 21 characters.
const ORIGIN = 'http://localhost:5173';
const POLICY = webauthnPolicy('localhost', ORIGIN);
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
function dustOf(ledger, bytes, params) {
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
  await writeFile(copy, await artifact.read('contract/index.js'));
  const acc = /** @type {AccModule} */ (await importFile(copy));
  const runtime = await import('@midnight-ntwrk/compact-runtime');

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

/**
 * Runs one full p256 birth with a software key. Each account has its own store, as each device
 * holds one account.
 * @param {Local} local
 * @param {(progress: DeployProgress) => void} [onProgress]
 */
export async function birth(local, onProgress) {
  const { ledger, artifact, acc, verifierKey } = local;
  const manifest = artifact.manifest;
  const birthSet = [...manifest.circuits.shared, ...manifest.circuits.p256];
  const params = await local.indexer.ledgerParameters();
  const keys = new Map();
  for (const circuit of birthSet) keys.set(circuit, await verifierKey(circuit));
  const price = createWavePrice(ledger, {
    ledgerParameters: params.bytes,
    networkId: NETWORK_ID,
    verifierKeys: keys,
  });
  const plan = planBirth({ manifest, arm: 'p256', price });
  // A scalar from 1 to n - 1: a random 32 bytes is out of range with odds of about 2^-32.
  const key = createSoftwareP256Provider({ secretKey: randomBytes(32), policy: POLICY });
  const prf = { first: randomBytes(32), second: randomBytes(32), userVerified: true };
  const kernel = new Kernel();
  const born = await prepareBirth({
    ledger,
    kernel,
    module: { contract: new acc.Contract(NO_COIN), pureCircuits: acc.pureCircuits },
    passkey: {
      credentialId: randomBytes(16),
      publicKey: await key.publicKey(),
      policy: POLICY,
      created: prf,
      readPrf: async () => prf,
    },
    plan,
    verifierKey,
    networkId: NETWORK_ID,
    randomBytes: (n) => randomBytes(n),
  });
  const platform = nodePlatform({ storeDir: await mkdtemp(join(tmpdir(), 'mn-local-')) });
  const record = await runBirth(born.record, {
    ledger,
    store: platform.store,
    sender: local.sender,
    prover: local.prover,
    indexer: local.indexer,
    authority: born.authority,
    booted: (bytes) => local.stateOf(bytes).booted,
    activate: activationCall({ artifact, contract: acc.Contract, networkId: NETWORK_ID }),
    verifierKey,
    timeoutMs: TIMEOUT_MS,
    sleep,
    ...(onProgress ? { onProgress } : {}),
  });
  return { record, plan, key, kernel, viewing: born.viewing, address: record.address };
}

/** @typedef {Awaited<ReturnType<typeof birth>>} Account */

/**
 * Builds, proves, pays, and sends one call, and follows it to `final`.
 * @param {Local} local
 * @param {ContractAddress} address
 * @param {string} circuit
 * @param {(inputs: import('../packages/core/dist/index.js').CallInputs) => Promise<readonly unknown[]>} args
 * @param {import('../packages/core/dist/chain.js').AccCallInput['witnesses']} [witnesses]
 */
export async function call(local, address, circuit, args, witnesses = NO_COIN) {
  const started = Date.now();
  /** @type {number[]} */
  const proofs = [];
  const status = await local.sender.send(
    async () => {
      const inputs = await local.indexer.callInputs(address);
      if (inputs === undefined) throw new Error(`no account ${address}`);
      const { bytes } = await buildAccCall({
        artifact: local.artifact,
        contract: local.acc.Contract,
        witnesses,
        state: inputs.state,
        ledgerParameters: inputs.ledgerParameters,
        zswapChainState: inputs.zswapChainState,
        circuit,
        args: await args(inputs),
        coinPublicKey: '00'.repeat(32),
        encryptionPublicKey: '00'.repeat(32),
        networkId: NETWORK_ID,
        ttlSeconds: 600,
      });
      const proving = Date.now();
      const proven = await local.prover.prove({ stage: 'unproven', bytes }, [circuit]);
      proofs.push(Date.now() - proving);
      return proven;
    },
    { account: address, until: 'final', timeoutMs: TIMEOUT_MS },
  );
  return { status, ms: Date.now() - started, proofMs: proofs };
}

/**
 * The `P256Auth` of one owner call, signed by the account's key over the state that `inputs` read.
 * @template {import('../packages/core/dist/index.js').DeviceOperation} K
 * @param {Local} local
 * @param {Account} account
 * @param {import('../packages/core/dist/index.js').CallInputs} inputs
 * @param {K} operation
 * @param {import('../packages/core/dist/index.js').DeviceOperationArgs[K]} operationArgs
 */
export async function ownerAuth(local, account, inputs, operation, operationArgs) {
  const state = local.stateOf(inputs.state.bytes);
  const { auth_nonce } = state;
  const publicKey = await account.key.publicKey();
  const useCounter = liveUseCounter(
    local.acc,
    { address: account.address, publicKey, policy: POLICY },
    { authNonce: auth_nonce, deviceEpoch: state.device_epoch, devices: state.devices },
  );
  if (useCounter === undefined) throw new Error('the key has no live device entry');
  const challenge = deviceChallenge('p256', operation, operationArgs, {
    address: account.address,
    publicKey,
    authNonce: auth_nonce,
  });
  const assertion = await account.key.sign(challenge.bytes);
  if (assertion.scheme !== 'p256') throw new Error('the key is not a p256 key');
  return p256AuthArgument(assertion, {
    challenge: challenge.bytes,
    publicKey,
    policy: POLICY,
    originLength: ORIGIN.length,
    useCounter,
  });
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
