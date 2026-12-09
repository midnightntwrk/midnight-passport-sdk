import type { BindingSource } from '@midnight-ntwrk/mn-passport-contract';
import {
  AssertionProfileError,
  fromHex,
  NameNotRegisteredError,
  NameRefusedError,
  checkP256Assertion,
  liveUseCounter,
  p256KeyCandidates,
  webauthnPolicy,
  type CallOptions,
  type Indexer,
  type Names,
  type P256Assertion,
  type P256EntryCircuits,
} from '@midnight-ntwrk/mn-passport-core';
import {
  readAccountLedger,
  readDeviceLedger,
  resolveAccount,
  type AccountLedgerOf,
  type ResolvedAccount,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  checkSignIn,
  type SignIn,
  type SignInExpectation,
  type SignInMessage,
  type SignInRefusal,
} from '@midnight-ntwrk/mn-passport-protocol';

// Every supported runtime has `URLSearchParams`. The lib is ES2022 only.
const { URLSearchParams } = globalThis as typeof globalThis & {
  URLSearchParams: new (init: string | Record<string, string>) => {
    get(name: string): string | null;
    toString(): string;
  };
};

/** What the dApp asks Passport to sign. Passport adds the account. */
export type SignInAsk = Omit<SignInMessage, 'account'>;

export type SignInAnswer =
  | { readonly result: 'signed'; readonly signIn: SignIn; readonly assertion: P256Assertion }
  /** `error` is a code such as `access_denied`. */
  | { readonly result: 'error'; readonly error: string };

/** The Passport sign-in page, with the ask in the fragment so that no server log keeps it. */
export function signInUrl(passportApp: string, ask: SignInAsk, redirectUri: string): string {
  const { domain, uri, chainId, nonce, issuedAt, expirationTime } = ask;
  const signin = JSON.stringify({ domain, uri, chainId, nonce, issuedAt, expirationTime });
  return `${passportApp}/signin#${new URLSearchParams({ signin, redirect_uri: redirectUri }).toString()}`;
}

/** `undefined` when the fragment is not a sign-in answer. It checks the form only. */
export function readSignInAnswer(fragment: string): SignInAnswer | undefined {
  const params = new URLSearchParams(fragment.replace(/^#/, ''));
  const error = params.get('error');
  if (error !== null) return { result: 'error', error };
  let sent: unknown;
  try {
    sent = JSON.parse(params.get('signin') ?? '');
  } catch {
    return undefined;
  }
  if (typeof sent !== 'object' || sent === null) return undefined;
  const field = (name: string): unknown => (sent as Record<string, unknown>)[name];
  const bytes = (name: string): Uint8Array | undefined => {
    const value = field(name);
    // An empty string is valid hex, so a missing field must not read as no bytes.
    return typeof value === 'string' && value !== '' ? fromHex(value) : undefined;
  };
  const version = field('version');
  const { major, minor } =
    typeof version === 'object' && version !== null ? (version as Record<string, unknown>) : {};
  const message = field('message');
  const name = field('name');
  const signature = bytes('signature');
  const authenticatorData = bytes('authenticatorData');
  const clientDataJSON = bytes('clientDataJSON');
  if (
    typeof major !== 'number' ||
    typeof minor !== 'number' ||
    typeof message !== 'string' ||
    typeof name !== 'string' ||
    !signature ||
    !authenticatorData ||
    !clientDataJSON
  ) {
    return undefined;
  }
  return {
    result: 'signed',
    signIn: { version: { major, minor }, message, name },
    assertion: { scheme: 'p256', signature, authenticatorData, clientDataJSON },
  };
}

export interface SignInVerifier extends BindingSource {
  readonly names: Pick<Names, 'resolve' | 'namesOf'>;
  readonly indexer: Pick<Indexer, 'contractState'>;
  /** The compiled module of the account's build. */
  readonly module: { readonly ledger: AccountLedgerOf; readonly pureCircuits: P256EntryCircuits };
  /**
   * Returns `true` and marks `nonce` used only when this dApp gave it to this session and it is not
   * used yet. A nonce of another session must return `false`, or a sign-in that an attacker made
   * logs the victim in. It must be atomic: two calls with one nonce never both return `true`.
   */
  readonly useNonce: (nonce: string) => Promise<boolean>;
}

export interface SignInSite extends SignInExpectation {
  /** The RP ID and the origin of the Passport app, where the owner passkey lives. */
  readonly passport: { readonly rpId: string; readonly origin: string };
}

/**
 * `signature`: the assertion is not over the sign-in. `not-a-device`: the key is not a live device
 * of the account now. `replay`: the nonce was used.
 */
export type SignInVerifyRefusal = SignInRefusal | 'signature' | 'not-a-device' | 'replay';

export type SignInVerification =
  | { readonly ok: true; readonly account: string; readonly name: string }
  | { readonly ok: false; readonly reason: SignInVerifyRefusal };

/**
 * Checks the text, the name, the passkey signature, and that the key is a live device of the
 * account, then uses the nonce. Rejects with `NamesUnreachableError` and the indexer's errors.
 */
export async function verifySignIn(
  verifier: SignInVerifier,
  signIn: SignIn,
  assertion: P256Assertion,
  site: SignInSite,
  options?: CallOptions,
): Promise<SignInVerification> {
  const refuse = (reason: SignInVerifyRefusal): SignInVerification => ({ ok: false, reason });
  let resolved: ResolvedAccount | undefined;
  const lookup = {
    resolve: async (name: string): Promise<string> => {
      try {
        resolved = await resolveAccount(verifier, name, options);
        return resolved.address;
      } catch (error) {
        // A name that is not an account cannot match the signed one, so it refuses as `name`.
        if (error instanceof NameNotRegisteredError || error instanceof NameRefusedError) return '';
        throw error;
      }
    },
  };
  const checked = await checkSignIn(signIn, site, lookup);
  if (!checked.ok) return checked;
  if (resolved === undefined) throw new Error('checkSignIn passed without a name lookup.');
  const { originLength } = resolved.binding.artifact.binding;
  const { account, name, nonce, digest } = checked;
  // A name can resolve to an account that does not own it.
  if (!(await verifier.names.namesOf(account, options)).includes(name)) return refuse('name');

  const policy = webauthnPolicy(site.passport.rpId, site.passport.origin);
  const keys = p256KeyCandidates(assertion);
  const [first] = keys;
  if (first === undefined) return refuse('signature');
  try {
    // One signature fits each candidate, so one check covers both.
    checkP256Assertion(assertion, { challenge: digest, publicKey: first, policy, originLength });
  } catch (error) {
    if (error instanceof AssertionProfileError) return refuse('signature');
    throw error;
  }

  const state = await verifier.indexer.contractState(account, options);
  if (state === undefined) return refuse('not-a-device');
  const ledger = await readAccountLedger(state.bytes, verifier.module.ledger);
  const { device_epoch: deviceEpoch, devices } = readDeviceLedger(ledger);
  const live = { authNonce: ledger.auth_nonce, deviceEpoch, devices };
  const devicesFound = keys.filter(
    (publicKey) =>
      liveUseCounter(verifier.module, { address: account, publicKey, policy }, live) !== undefined,
  );
  // Two would need the second key enrolled too, so the signer is unknown.
  if (devicesFound.length !== 1) return refuse('not-a-device');

  if (!(await verifier.useNonce(nonce))) return refuse('replay');
  return { ok: true, account, name };
}
