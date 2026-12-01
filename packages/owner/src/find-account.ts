import {
  identifyBinding,
  readDeployedCircuits,
  type ArtifactRead,
  type BindingRow,
  type Identified,
} from '@midnight-ntwrk/mn-passport-contract';
import {
  CancelledError,
  checkP256Assertion,
  p256KeyCandidates,
  toHex,
  webauthnPolicy,
  type Indexer,
  type WebAuthnAssertion,
} from '@midnight-ntwrk/mn-passport-core';
import { ledgerUseCounter, type AccLookupModule } from './account.js';
import {
  PasskeyError,
  p256Assertion,
  passkeyWebAuthn,
  type Passkey,
  type PasskeySite,
} from './passkey.js';

export type PasskeyAccount =
  | {
      readonly state: 'found';
      readonly address: string;
      /** With status `unsupported`, build no call for this account. */
      readonly binding: Identified;
      /** What `passkeySigner` needs, with this `site`. */
      readonly passkey: Pick<Passkey, 'credentialId' | 'publicKey'>;
      readonly useCounter: bigint;
    }
  /** WebAuthn gives the same answer for a dismissed prompt. */
  | { readonly state: 'no-passkey' }
  | {
      readonly state: 'no-account';
      /** `user-handle`: the passkey names no address, as a mode 0 passkey does. */
      readonly reason: 'user-handle' | 'no-contract';
    }
  | {
      readonly state: 'not-a-device';
      readonly address: string;
      /** `not-active`: the first device has not activated the account yet. */
      readonly reason: 'not-active' | 'not-listed';
    };

export interface FindOptions {
  readonly site: PasskeySite;
  /** An unreachable source rejects with `IndexerUnreachableError`. It never reads as "no account". */
  readonly indexer: Indexer;
  readonly module: AccLookupModule;
  /** Reads the manifest of a build in the binding registry. */
  readonly readFor: (row: BindingRow) => ArtifactRead;
}

/**
 * The account of a passkey, with no local data: one prompt, and nothing sent. The authority and
 * viewing keys stay on the first device, so a found account can only sign owner calls here.
 * An account that matches no build, or more than one, rejects with the registry's error.
 */
export function findAccountByPasskey(options: FindOptions): Promise<PasskeyAccount> {
  return findAccountWith(options, (onChain) => identifyBinding(onChain, options.readFor));
}

/** Not exported from the package. A test gives its own build table through `identify`. */
export async function findAccountWith(
  options: Omit<FindOptions, 'readFor'>,
  identify: (onChain: ReadonlyMap<string, string>) => Promise<Identified>,
): Promise<PasskeyAccount> {
  const { site, indexer, module } = options;
  const webauthn = passkeyWebAuthn(site);
  const challenge = site.platform.randomBytes(32);
  let asserted: WebAuthnAssertion;
  try {
    // No credential list: the authenticator offers each passkey of the site.
    asserted = await webauthn.get({ rpId: site.rpId, challenge });
  } catch (error) {
    if (error instanceof CancelledError && error.by === 'user') return { state: 'no-passkey' };
    throw error;
  }
  const { userHandle } = asserted;
  if (userHandle?.length !== 32) return { state: 'no-account', reason: 'user-handle' };
  const address = toHex(userHandle);
  const assertion = p256Assertion(asserted);
  const policy = webauthnPolicy(site.rpId, site.origin);
  // One signature fits two keys. Only the signer's key can be a device of the account.
  const keys = p256KeyCandidates(assertion);
  const [first] = keys;
  if (first === undefined) throw new PasskeyError('public-key');
  // Each key verifies the signature, so one check covers both. A refusal costs no chain read.
  checkP256Assertion(assertion, {
    challenge,
    publicKey: first,
    policy,
    originLength: site.originLength,
  });

  const state = await indexer.contractState(address);
  if (state === undefined) return { state: 'no-account', reason: 'no-contract' };
  const binding = await identify(await readDeployedCircuits(state.bytes));
  if (binding.arms.p256 === 'absent') {
    return { state: 'not-a-device', address, reason: 'not-listed' };
  }
  const ledger = module.ledger(state.bytes);
  if (!ledger.booted) return { state: 'not-a-device', address, reason: 'not-active' };
  const devices = keys.flatMap((publicKey) => {
    const useCounter = ledgerUseCounter(module, { address, publicKey, policy }, ledger);
    return useCounter === undefined ? [] : [{ publicKey, useCounter }];
  });
  const [device] = devices;
  // Two would need the second key enrolled too, so the signer is unknown.
  if (device === undefined || devices.length > 1) {
    return { state: 'not-a-device', address, reason: 'not-listed' };
  }
  return {
    state: 'found',
    address,
    binding,
    passkey: { credentialId: asserted.credentialId, publicKey: device.publicKey },
    useCounter: device.useCounter,
  };
}
