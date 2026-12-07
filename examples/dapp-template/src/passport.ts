import { browserPlatform } from '@midnight-ntwrk/mn-passport-adapter-browser';
import { nodeBroadcast, sponsorFees } from '@midnight-ntwrk/mn-passport-adapter-broadcast';
import { createIndexer } from '@midnight-ntwrk/mn-passport-adapter-indexer';
import { remoteProver } from '@midnight-ntwrk/mn-passport-adapter-prover-remote';
import {
  connect,
  grantKey,
  proverDisclosure,
  receiveGrant,
  reconcileGrantWithdrawal,
  resumeConnection,
  signInUrl,
  storeConsentRecord,
  verifySignIn,
  withdrawWithGrant,
  type Connection,
  type ConnectedGrant,
  type GrantAnswer,
  type GrantReconciliation,
  type GrantRequestInput,
  type SignInAnswer,
  type SignInVerification,
} from '@midnight-ntwrk/mn-passport-connect';
import { openAccBuild } from '@midnight-ntwrk/mn-passport-contract';
import { createSender } from '@midnight-ntwrk/mn-passport-core';
import { signInNames } from './names';
import { keep, load } from './store';

const config = __DAPP_CONFIG__;
export const platform: ReturnType<typeof browserPlatform> = browserPlatform({ namespace: 'dapp' });
const chain = `midnight:${config.networkId}`;
const svc = `${location.origin}/svc`;
const indexerUrl = `${svc}/indexer/api/v4/graphql`;
const NONCES = 'dapp/sign-in-nonces';
const SIGN_IN_MS = 5 * 60_000;
const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const noLock = <A>(_name: string, fn: () => Promise<A>): Promise<A> => fn();
export const lock: <A>(name: string, fn: () => Promise<A>) => Promise<A> = platform.lock ?? noLock;

async function readAcc(path: string): Promise<Uint8Array> {
  const answer = await fetch(`/acc/${path}`);
  if (!answer.ok) throw new Error(`/acc/${path} answered ${String(answer.status)}.`);
  return new Uint8Array(await answer.arrayBuffer());
}

async function wire() {
  await platform.loadRuntimes();
  // Loaded after the runtimes, which it needs at import.
  const build = await openAccBuild(readAcc, () => import('passport-acc-contract'));
  const indexer = createIndexer({
    indexerUrl,
    indexerWsUrl: `${indexerUrl.replace(/^http/, 'ws')}/ws`,
    nodeUrl: `${svc}/node`,
    http: platform.http,
    pollMs: 1000,
  });
  const prover = remoteProver({
    url: `${svc}/prover`,
    platform,
    verifierKey: ({ circuitId }) => build.verifierKey(circuitId),
    consent: {
      disclosure: proverDisclosure(config.proverOperator),
      ask: async ({ operator, long }) =>
        window.confirm(`${operator}\n\n${long}\n\nAllow remote proving?`) ? 'accepted' : 'declined',
      record: storeConsentRecord(platform.store, 'dapp/prover-consent'),
    },
    defaultTimeoutMs: 600_000,
  });
  const sender = createSender({
    fees: sponsorFees({ url: `${svc}/sponsor`, platform, requestTimeoutMs: 180_000 }),
    broadcast: nodeBroadcast({ url: `${svc}/node`, platform, indexer, pollMs: 1000 }),
    indexer,
  });
  return { build, indexer, prover, sender };
}
let wired: ReturnType<typeof wire> | undefined;
const sdk = () =>
  (wired ??= wire().catch((error: unknown) => {
    wired = undefined;
    throw error;
  }));

/** Only a new allowance navigates to Passport. */
export async function openConnection(
  scope: GrantRequestInput['scope'],
  account: string | undefined,
  grant: ConnectedGrant | undefined,
): Promise<void> {
  const wired = grant && (await sdk());
  const result = await connect({
    ...(grant && wired
      ? { saved: { grant, module: wired.build.module, indexer: wired.indexer } }
      : {}),
    platform,
    origin: location.origin,
    redirectUri: `${location.origin}/granted`,
    authorizer: config.passportApp,
    chain,
    ...(account === undefined ? {} : { account }),
    scope,
    now: Math.floor(Date.now() / 1000),
  });
  if (result.state === 'live') return;
  if (result.state === 'pending') throw new Error('Check the previous payment first.');
  if (result.state !== 'redirect') throw new Error('Cannot check the allowance yet. Try again.');
  location.assign(result.url);
  return new Promise(() => undefined);
}

/** Checks the answer on chain. It waits about a minute for a new account to reach our indexer. */
export async function finishGrant(fragment: string): Promise<GrantAnswer> {
  const { build, indexer } = await sdk();
  return receiveGrant({ store: platform.store, lock, module: build.module, indexer }, fragment);
}

/** Goes to Passport for a sign-in. */
export async function askForSignIn(): Promise<never> {
  const nonce = Array.from(platform.randomBytes(32), (b) => ALPHANUMERIC[b % 62]).join('');
  await lock(NONCES, async () => {
    const open = (await load<string[]>(platform.store, NONCES)) ?? [];
    await keep(platform.store, NONCES, [...open, nonce].slice(-5));
  });
  const now = Date.now();
  const ask = {
    domain: location.host,
    uri: `${location.origin}/`,
    chainId: chain,
    nonce,
    issuedAt: new Date(now).toISOString(),
    expirationTime: new Date(now + SIGN_IN_MS).toISOString(),
  };
  location.assign(signInUrl(config.passportApp, ask, `${location.origin}/signed-in`));
  return new Promise(() => undefined);
}

/**
 * Checks the signature, that a live device of the account made it, and the name. This page
 * checks it for itself. A dApp with a server checks it there and keeps the nonces there.
 */
export async function checkSignIn(
  answer: Extract<SignInAnswer, { result: 'signed' }>,
): Promise<SignInVerification> {
  const { build, indexer } = await sdk();
  const passport = URL.parse(config.passportApp);
  if (passport === null) throw new TypeError('DAPP_PASSPORT_APP is not a URL.');
  const verifier = {
    names: signInNames({ networkId: config.networkId, indexerUrl, namesRoot: config.namesRoot }),
    indexer,
    ...build,
    useNonce: (nonce: string) =>
      lock(NONCES, async () => {
        const open = (await load<string[]>(platform.store, NONCES)) ?? [];
        if (!open.includes(nonce)) return false;
        await keep(
          platform.store,
          NONCES,
          open.filter((n) => n !== nonce),
        );
        return true;
      }),
  };
  return verifySignIn(verifier, answer.signIn, answer.assertion, {
    origin: location.origin,
    chainId: chain,
    now: Date.now(),
    // `Issued At` is when this page asked, so it is as old as the time the user took in Passport.
    toleranceMs: SIGN_IN_MS,
    passport: { rpId: passport.hostname, origin: passport.origin },
  });
}

export async function checkPayment(
  grant: ConnectedGrant,
): Promise<GrantReconciliation<ConnectedGrant>> {
  const { indexer } = await sdk();
  return reconcileGrantWithdrawal(indexer, grant);
}

/**
 * Pays from the account under the grant, with no Passport prompt. `save` stores the grant before
 * the payment goes out, so a reload keeps the new total. Returns the grant to keep. Call it under
 * `lock`, with the grant stored last.
 */
export async function pay(
  grant: ConnectedGrant,
  amount: bigint,
  recipient: string,
  save: (grant: ConnectedGrant) => Promise<void>,
): Promise<ConnectedGrant> {
  const { build, indexer, prover, sender } = await sdk();
  const done = await withdrawWithGrant(
    {
      artifact: build.artifact,
      contract: build.module.Contract,
      ledger: build.module.ledger,
      indexer,
      networkId: config.networkId,
      ttlSeconds: 1200,
      key: grantKey(platform, grant),
      grant,
      prover,
      sender,
      timeoutMs: 300_000,
      onSending: save,
    },
    { color: new Uint8Array(32), amount, recipient },
  );
  return done.grant;
}

export async function connection(
  account: string | undefined,
  grant: ConnectedGrant | undefined,
): Promise<Connection> {
  if (!grant) return { state: 'none' };
  const { build, indexer } = await sdk();
  return resumeConnection({
    platform,
    module: build.module,
    indexer,
    origin: location.origin,
    account,
    grant,
  });
}
