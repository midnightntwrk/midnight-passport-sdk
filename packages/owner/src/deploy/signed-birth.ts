import {
  checkP256Assertion,
  recoverP256Key,
  toHex,
  webauthnPolicy,
  type DeviceKey,
  type DeviceKeys,
  type LocalStore,
  type WebAuthnAssertion,
} from '@midnight-ntwrk/mn-passport-core';
import { midnightChainId } from '@midnight-ntwrk/mn-passport-protocol';
import { saveRecord } from '../account.js';
import { fromHex } from '../bytes.js';
import {
  AuthorityKey,
  AuthorityKeyMismatchError,
  DeviceKeyLostError,
  prfInputs,
  zeroSource,
  rewrapUnderPrf,
  TemporaryBootKey,
  type BirthWraps,
  type PrfInputs,
  type PrfResult,
  type SecretHandle,
  type WrappedKey,
} from '../kernel/index.js';
import {
  createPasskey,
  PasskeyError,
  p256Assertion,
  passkeyWebAuthn,
  type Passkey,
  type PasskeySite,
} from '../passkey.js';
import type { Ledger } from './price.js';
import {
  construct,
  deployOf,
  holdViewing,
  readSessionPrf,
  type AccBirthModule,
  type BirthOptions,
  type SessionPasskey,
} from './birth.js';
import { activationChallenge, approvalOf } from './activate.js';
import { requireActivation } from './plan.js';
import { loadRecord, type ActivationApproval, type SignedBirthRecord } from './record.js';
import {
  bootstrapNetwork,
  signedBootCommitment,
  type BootstrapNetwork,
  type SignedBootCircuits,
} from './signed-boot.js';

/** The parts of the compiled ACC module that a mode 1 birth runs. */
export interface AccSignedBirthModule {
  readonly contract: AccBirthModule['contract'];
  readonly pureCircuits: Pick<
    SignedBootCircuits,
    | 'derive_bootstrap_network'
    | 'derive_signed_boot_commitment'
    | 'challenge_signed_boot_jubjub'
    | 'compute_public_point_with_jubjub'
    | 'derive_signed_boot_intent'
    | 'challenge_signed_boot_passkey'
  >;
}

export interface SignedBirthOptions extends Omit<BirthOptions, 'module' | 'passkey'> {
  readonly module: AccSignedBirthModule;
  /**
   * From the SDK config of the network. The CAIP-2 ID, when given, must be `midnight:<networkId>`.
   * For a network in the MIP-0008 registry, the genesis hash must be the registry hash.
   */
  readonly network: Omit<BootstrapNetwork, 'caip2Id'> & { readonly caip2Id?: string };
  /** Takes a network outside the MIP-0008 registry, such as `undeployed`. For a local chain only. */
  readonly allowUnregistered?: boolean;
  /** The site of the passkey that the birth registers after the deploy. */
  readonly site: PasskeySite;
  readonly deviceKeys: DeviceKeys;
}

export interface SignedBirth {
  readonly record: SignedBirthRecord;
  readonly authority: AuthorityKey;
  readonly viewing: SecretHandle;
  /** Approves the first passkey. The caller disposes it after activation. */
  readonly temporary: TemporaryBootKey;
}

const hexOf = (key: WrappedKey): { publicKey: string; wrap: string } => ({
  publicKey: toHex(key.publicKey),
  wrap: toHex(key.wrap),
});

const bytesOf = (key: { readonly publicKey: string; readonly wrap: string }): WrappedKey => ({
  publicKey: fromHex(key.publicKey),
  wrap: fromHex(key.wrap),
});

/**
 * A mode 1 birth: the deploy needs no passkey. The three secrets wait under a new device key.
 * Nothing is sent. Save the record before the first send.
 */
export async function prepareSignedBirth(options: SignedBirthOptions): Promise<SignedBirth> {
  const { ledger, module, site } = options;
  requireActivation(options.plan);
  // Before the key: a bad config must leave no device key behind.
  // A site that cannot register a passkey would pay for a deploy that it cannot finish.
  passkeyWebAuthn(site);
  const policy = webauthnPolicy(site.rpId, site.origin);
  // The deploy goes to `networkId`, so a sealed ID of another chain would be wrong.
  const chain = midnightChainId(`midnight:${options.networkId}`, options);
  const { caip2Id } = chain;
  if ((options.network.caip2Id ?? caip2Id) !== caip2Id) {
    throw new RangeError(`The network config is not the one of ${caip2Id}.`);
  }
  if (chain.genesisHash !== undefined && toHex(options.network.genesisHash) !== chain.genesisHash) {
    throw new RangeError(`The genesis hash is not the one of ${caip2Id} in MIP-0008.`);
  }
  const network = bootstrapNetwork(module.pureCircuits, { ...options.network, caip2Id });
  // A new name for each birth, so a second birth cannot replace the key of a saved one.
  const deviceKey = `birth:${toHex(options.randomBytes(16))}`;
  const device = await options.deviceKeys.create(deviceKey);
  const { key: authority, wrapped } = await AuthorityKey.create(ledger, device);
  const { viewing, handle } = await holdViewing(options.kernel, device);
  const temporary = TemporaryBootKey.create(module.pureCircuits);
  const boot = signedBootCommitment(module.pureCircuits, network, temporary.publicKey, policy);
  const constructed = await construct(
    module.contract,
    options.randomBytes,
    boot,
    viewing.publicKey,
    network,
  );
  const deploy = await deployOf(options, constructed, authority);
  return {
    authority,
    viewing: handle,
    temporary,
    record: {
      version: 2,
      networkId: options.networkId,
      address: deploy.address,
      deploy: toHex(deploy.tx),
      plan: options.plan,
      network: toHex(network),
      boot: toHex(boot),
      policy: { rpIdHash: toHex(policy.rpIdHash), origin: policy.origin },
      deviceKey,
      staleDeviceKey: undefined,
      authority: hexOf(wrapped),
      viewing: hexOf(viewing),
      temporary: hexOf(await temporary.wrap(device)),
      passkey: undefined,
      registering: undefined,
      approval: undefined,
      inFlight: undefined,
    },
  };
}

export interface RegisterOptions {
  readonly record: SignedBirthRecord;
  readonly circuits: AccSignedBirthModule['pureCircuits'];
  readonly store: LocalStore;
  readonly deviceKeys: DeviceKeys;
  readonly site: PasskeySite & {
    readonly rpName: string;
    readonly user: { readonly name: string; readonly displayName: string };
  };
}

/**
 * Registers the passkey with the account address as `user.id`, and moves the three wraps under
 * its PRF. Two prompts: the create, then one sign-in that reads the PRF and approves the
 * activation, so the run asks for no more. After a stop between the create and the save, it finds
 * that passkey instead, also with two prompts, and the activation asks for its own. A security key
 * that gives the PRF inside its signed data costs one more prompt. A passkey whose sign-in the
 * contract would refuse rejects with `AssertionProfileError`, one with no user verification with
 * `PasskeyError`, and its mark is cleared, so the user can try another authenticator.
 */
export async function registerPasskey(
  options: RegisterOptions,
): Promise<{ readonly record: SignedBirthRecord; readonly passkey: Passkey }> {
  const { record, site } = options;
  const temporary = record.temporary.wrap;
  if (record.deviceKey === undefined || temporary === undefined) {
    throw new RangeError('The record has its passkey already.');
  }
  const device = await options.deviceKeys.get(record.deviceKey);
  if (device === undefined) throw new DeviceKeyLostError();
  // The boot commits to the policy, so a passkey of another site can never activate.
  const policy = webauthnPolicy(site.rpId, site.origin);
  if (toHex(policy.rpIdHash) !== record.policy.rpIdHash || policy.origin !== record.policy.origin) {
    throw new PasskeyError('origin');
  }
  const inputs = await prfInputs();
  const stored = await loadRecord(options.store, record.address);
  const unmark = async (error: unknown): Promise<never> => {
    await saveRecord(options.store, { ...record, registering: undefined });
    throw error;
  };
  // A dismissed prompt keeps the mark. A key with no PIN would refuse again.
  const unmarkNoPin = (error: unknown): Promise<never> =>
    error instanceof PasskeyError && error.reason === 'user-verification'
      ? unmark(error)
      : Promise.reject(error);
  let passkey: Passkey;
  let trial: SignIn;
  let approving: SignedBirthRecord | undefined;
  if (stored?.registering === true) {
    // The key comes only from this sign-in, so it cannot sign the activation challenge.
    ({ passkey, trial } = await findPasskey(site, record.address, inputs).catch(unmarkNoPin));
  } else {
    // A stop after the create and before the save would leave a passkey that no record names.
    await saveRecord(options.store, { ...record, registering: true });
    ({ passkey } = await createPasskey({ ...site, userId: fromHex(record.address) }).catch(unmark));
    approving = { ...record, passkey: hexOfPasskey(passkey) };
    const challenge = activationChallenge(approving, options.circuits);
    trial = await signIn(site, passkey.credentialId, inputs, challenge).catch(unmarkNoPin);
  }
  let prf: PrfResult;
  try {
    // Without this check, a passkey outside the profile would leave the account dormant for good.
    prf = checkSignIn(site, passkey.publicKey, trial);
  } catch (error) {
    return unmark(error);
  }
  let approval: ActivationApproval | undefined;
  if (approving !== undefined) {
    try {
      approval = await approveWithDevice(approving, trial, device, options.circuits, site);
    } catch (error) {
      zeroPrf(trial.asserted);
      throw error;
    }
  }
  const wraps: BirthWraps = await rewrapUnderPrf(device, prf, {
    authority: bytesOf(record.authority),
    viewing: bytesOf(record.viewing),
    temporary: bytesOf({ publicKey: record.temporary.publicKey, wrap: temporary }),
  });
  const next: SignedBirthRecord = {
    ...record,
    deviceKey: undefined,
    staleDeviceKey: record.deviceKey,
    authority: hexOf(wraps.authority),
    viewing: hexOf(wraps.viewing),
    temporary: hexOf(wraps.temporary),
    passkey: hexOfPasskey(passkey),
    registering: undefined,
    approval,
  };
  // Only a stored PRF wrap makes the device wrap safe to lose.
  await saveRecord(options.store, next);
  return { record: await dropStaleDeviceKey(options.store, options.deviceKeys, next), passkey };
}

/**
 * Lets the next registration create a new passkey, after a sign-in could not find the pending one.
 * Call it only after the user confirms: a passkey that the create made stays unusable.
 */
export async function discardPendingPasskey(
  store: LocalStore,
  record: SignedBirthRecord,
): Promise<SignedBirthRecord> {
  // A stale copy must not replace a record that holds the PRF wraps of a saved passkey.
  const stored = (await loadRecord(store, record.address)) ?? record;
  if (stored.passkey !== undefined) {
    throw new RangeError('The record has its passkey already.');
  }
  const next = { ...stored, registering: undefined };
  await saveRecord(store, next);
  return next;
}

/** Deletes the device key that the PRF wraps replaced, then clears its name. */
export async function dropStaleDeviceKey(
  store: LocalStore,
  deviceKeys: DeviceKeys,
  record: SignedBirthRecord,
): Promise<SignedBirthRecord> {
  if (record.staleDeviceKey === undefined) return record;
  await deviceKeys.delete(record.staleDeviceKey);
  const next = { ...record, staleDeviceKey: undefined };
  await saveRecord(store, next);
  return next;
}

interface SignIn {
  readonly challenge: Uint8Array;
  readonly asserted: WebAuthnAssertion;
}

// The ED flag: extension outputs follow the signature counter.
const EXTENSION_DATA = 0x80;

/**
 * The PRF and a signature for the contract. A security key gives the PRF through `hmac-secret`,
 * inside the signed data, which the contract does not take. Then a second prompt with no PRF signs.
 */
async function signIn(
  site: PasskeySite,
  credentialId: Uint8Array,
  inputs: PrfInputs,
  challenge: Uint8Array = site.platform.randomBytes(32),
): Promise<SignIn> {
  const { webauthn } = site.platform;
  if (!webauthn) throw new PasskeyError('no-webauthn');
  const request = { rpId: site.rpId, challenge, allowCredentialIds: [credentialId] };
  const asserted = await webauthn.get({ ...request, prf: inputs });
  if (!asserted.userVerified) {
    zeroPrf(asserted);
    throw new PasskeyError('user-verification');
  }
  const data = asserted.authenticatorData;
  if (data.length <= 37 || ((data[32] ?? 0) & EXTENSION_DATA) === 0) {
    return { challenge, asserted };
  }
  let signed: WebAuthnAssertion;
  try {
    signed = await webauthn.get(request);
  } catch (error) {
    zeroPrf(asserted);
    throw error;
  }
  // The same PRF arrays, so a later zero reaches the output that the adapter gave.
  return { challenge, asserted: { ...signed, prf: asserted.prf, userVerified: true } };
}

const hexOfPasskey = (passkey: Passkey): NonNullable<SignedBirthRecord['passkey']> => ({
  credentialId: toHex(passkey.credentialId),
  publicKey: toHex(passkey.publicKey),
});

/** The approval of a checked sign-in, signed by the temporary key under the device key. */
async function approveWithDevice(
  record: SignedBirthRecord,
  trial: SignIn,
  device: DeviceKey,
  circuits: AccSignedBirthModule['pureCircuits'],
  site: PasskeySite,
): Promise<ActivationApproval> {
  const wrap = record.temporary.wrap;
  if (wrap === undefined) throw new RangeError('The account is active already.');
  const wrapped = bytesOf({ publicKey: record.temporary.publicKey, wrap });
  const temporary = await TemporaryBootKey.open(circuits, device, wrapped);
  if (temporary === undefined) throw new DeviceKeyLostError();
  try {
    return approvalOf(record, p256Assertion(trial.asserted), { circuits, temporary, site });
  } finally {
    temporary.dispose();
  }
}

const zeroPrf = (asserted: WebAuthnAssertion): void => {
  asserted.prf?.first.fill(0);
  asserted.prf?.second?.fill(0);
};

/** The PRF of a sign-in that the contract profile accepts. Zeros the PRF on a refusal. */
function checkSignIn(site: PasskeySite, publicKey: Uint8Array, trial: SignIn): PrfResult {
  const { challenge, asserted } = trial;
  try {
    checkP256Assertion(p256Assertion(asserted), {
      challenge,
      publicKey,
      policy: webauthnPolicy(site.rpId, site.origin),
      originLength: site.originLength,
    });
  } catch (error) {
    zeroPrf(asserted);
    throw error;
  }
  return { ...asserted.prf, userVerified: asserted.userVerified };
}

/** Two prompts: a sign-in with no credential ID, then the sign-in that recovers the key. */
async function findPasskey(
  site: PasskeySite,
  address: string,
  inputs: PrfInputs,
): Promise<{ readonly passkey: Passkey; readonly trial: SignIn }> {
  if (!site.platform.webauthn) throw new PasskeyError('no-webauthn');
  // WebAuthn tells no dismissal from no passkey. Only `discardPendingPasskey` allows a new create.
  const found = await site.platform.webauthn.get({
    rpId: site.rpId,
    challenge: site.platform.randomBytes(32),
  });
  if (found.userHandle === undefined || toHex(found.userHandle) !== address) {
    throw new PasskeyError('user-handle');
  }
  const trial = await signIn(site, found.credentialId, inputs);
  let publicKey: Uint8Array | undefined;
  try {
    publicKey = recoverP256Key([found, trial.asserted].map(p256Assertion));
    if (publicKey === undefined) throw new PasskeyError('public-key');
  } catch (error) {
    zeroPrf(trial.asserted);
    throw error;
  }
  return {
    passkey: { credentialId: found.credentialId, publicKey, userId: found.userHandle },
    trial,
  };
}

export interface OpenSignedBirthOptions {
  readonly ledger: Ledger;
  readonly circuits: AccSignedBirthModule['pureCircuits'];
  readonly record: SignedBirthRecord;
  readonly deviceKeys: DeviceKeys;
  /** Read only once the passkey is registered: one prompt. */
  readonly passkey?: SessionPasskey;
}

/**
 * The keys that a resumed mode 1 run needs. Before registration it needs no prompt. An active
 * account has no temporary key, so it rejects: use `openAuthority`.
 */
export async function openSignedBirth(
  options: OpenSignedBirthOptions,
): Promise<{ readonly authority: AuthorityKey; readonly temporary: TemporaryBootKey }> {
  const { record } = options;
  const temporaryWrap = record.temporary.wrap;
  if (temporaryWrap === undefined) throw new RangeError('The account is active already.');
  let first: Uint8Array | DeviceKey;
  let again: Uint8Array | DeviceKey;
  if (record.deviceKey !== undefined) {
    const device = await options.deviceKeys.get(record.deviceKey);
    if (device === undefined) throw new DeviceKeyLostError();
    first = again = device;
  } else {
    if (options.passkey === undefined)
      throw new RangeError('A registered birth needs its passkey.');
    first = await readSessionPrf(options.passkey, record, 'first');
    // Both wraps use the authority output, and each open zeros its copy.
    again = first.slice();
  }
  const lost = (): Error =>
    record.deviceKey === undefined ? new AuthorityKeyMismatchError() : new DeviceKeyLostError();
  const authority = await AuthorityKey.open(options.ledger, first, bytesOf(record.authority));
  if (authority === undefined) {
    zeroSource(again);
    throw lost();
  }
  const temporary = await TemporaryBootKey.open(
    options.circuits,
    again,
    bytesOf({
      publicKey: record.temporary.publicKey,
      wrap: temporaryWrap,
    }),
  );
  if (temporary === undefined) {
    authority.dispose();
    throw lost();
  }
  return { authority, temporary };
}
