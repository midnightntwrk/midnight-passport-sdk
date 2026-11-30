import {
  checkP256Assertion,
  p256SignatureFromDer,
  toHex,
  webauthnPolicy,
  type DeviceKey,
  type DeviceKeys,
  type LocalStore,
} from '@midnight-ntwrk/mn-passport-core';
import { midnightChainId } from '@midnight-ntwrk/mn-passport-protocol';
import { saveRecord } from '../account.js';
import { fromHex } from '../bytes.js';
import {
  AuthorityKey,
  AuthorityKeyMismatchError,
  DeviceKeyLostError,
  prfInputs,
  takePrf,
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
  passkeyWebAuthn,
  type Passkey,
  type PasskeySite,
} from '../passkey.js';
import type { Ledger } from './price.js';
import {
  construct,
  deployOf,
  holdViewing,
  type AccBirthModule,
  type BirthOptions,
  type SessionPasskey,
} from './birth.js';
import { requireActivation } from './plan.js';
import type { SignedBirthRecord } from './record.js';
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
  requireActivation(options.plan, 1);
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
    1n,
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
      inFlight: undefined,
    },
  };
}

export interface RegisterOptions {
  readonly record: SignedBirthRecord;
  readonly store: LocalStore;
  readonly deviceKeys: DeviceKeys;
  readonly site: PasskeySite & {
    readonly rpName: string;
    readonly user: { readonly name: string; readonly displayName: string };
  };
}

/**
 * Registers the passkey with the account address as `user.id`, and moves the three wraps under
 * its PRF. Two prompts: the create, then one sign-in that reads the PRF. A passkey whose sign-in
 * the contract would refuse rejects with `AssertionProfileError`, and nothing is saved, so the
 * user can try another authenticator.
 */
export async function registerPasskey(
  options: RegisterOptions,
): Promise<{ readonly record: SignedBirthRecord; readonly passkey: Passkey }> {
  const { record, site } = options;
  if (record.deviceKey === undefined) throw new RangeError('The record has its passkey already.');
  const device = await options.deviceKeys.get(record.deviceKey);
  if (device === undefined) throw new DeviceKeyLostError();
  // The boot commits to the policy, so a passkey of another site can never activate.
  const policy = webauthnPolicy(site.rpId, site.origin);
  if (toHex(policy.rpIdHash) !== record.policy.rpIdHash || policy.origin !== record.policy.origin) {
    throw new PasskeyError('origin');
  }
  const inputs = await prfInputs();
  const { passkey } = await createPasskey({ ...site, userId: fromHex(record.address) });
  // Without this trial, a passkey outside the profile would leave the account dormant for good.
  const prf = await trialPrf(site, passkey, inputs);
  const wraps: BirthWraps = await rewrapUnderPrf(device, prf, {
    authority: bytesOf(record.authority),
    viewing: bytesOf(record.viewing),
    temporary: bytesOf(record.temporary),
  });
  const next: SignedBirthRecord = {
    ...record,
    deviceKey: undefined,
    staleDeviceKey: record.deviceKey,
    authority: hexOf(wraps.authority),
    viewing: hexOf(wraps.viewing),
    temporary: hexOf(wraps.temporary),
    passkey: { credentialId: toHex(passkey.credentialId), publicKey: toHex(passkey.publicKey) },
  };
  // Only a stored PRF wrap makes the device wrap safe to lose.
  await saveRecord(options.store, next);
  return { record: await dropStaleDeviceKey(options.store, options.deviceKeys, next), passkey };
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

async function trialPrf(
  site: PasskeySite,
  passkey: Pick<Passkey, 'credentialId' | 'publicKey'>,
  inputs: PrfInputs,
): Promise<PrfResult> {
  if (!site.platform.webauthn) throw new PasskeyError('no-webauthn');
  const challenge = site.platform.randomBytes(32);
  const asserted = await site.platform.webauthn.get({
    rpId: site.rpId,
    challenge,
    allowCredentialIds: [passkey.credentialId],
    prf: inputs,
  });
  try {
    checkP256Assertion(
      {
        scheme: 'p256',
        signature: p256SignatureFromDer(asserted.signature),
        authenticatorData: asserted.authenticatorData,
        clientDataJSON: asserted.clientDataJSON,
      },
      {
        challenge,
        publicKey: passkey.publicKey,
        policy: webauthnPolicy(site.rpId, site.origin),
        originLength: site.originLength,
      },
    );
  } catch (error) {
    asserted.prf?.first.fill(0);
    asserted.prf?.second?.fill(0);
    throw error;
  }
  return { ...asserted.prf, userVerified: asserted.userVerified };
}

export interface OpenSignedBirthOptions {
  readonly ledger: Ledger;
  readonly circuits: AccSignedBirthModule['pureCircuits'];
  readonly record: SignedBirthRecord;
  readonly deviceKeys: DeviceKeys;
  /** Read only once the passkey is registered: one prompt. */
  readonly passkey?: SessionPasskey;
}

/** The keys that a resumed mode 1 run needs. Before registration it needs no prompt. */
export async function openSignedBirth(
  options: OpenSignedBirthOptions,
): Promise<{ readonly authority: AuthorityKey; readonly temporary: TemporaryBootKey }> {
  const { record } = options;
  let first: Uint8Array | DeviceKey;
  let again: Uint8Array | DeviceKey;
  if (record.deviceKey !== undefined) {
    const device = await options.deviceKeys.get(record.deviceKey);
    if (device === undefined) throw new DeviceKeyLostError();
    first = again = device;
  } else {
    if (options.passkey === undefined)
      throw new RangeError('A registered birth needs its passkey.');
    const inputs = await prfInputs();
    first = takePrf(await options.passkey.readPrf({ first: inputs.first }), 'first');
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
  const temporary = await TemporaryBootKey.open(options.circuits, again, bytesOf(record.temporary));
  if (temporary === undefined) {
    authority.dispose();
    throw lost();
  }
  return { authority, temporary };
}
