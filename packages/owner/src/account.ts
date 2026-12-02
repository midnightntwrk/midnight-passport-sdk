import {
  identifyBinding,
  readDeployedCircuits,
  type BindingSource,
  type Identified,
} from '@midnight-ntwrk/mn-passport-contract';
import {
  PassportError,
  type Indexer,
  type LocalStore,
  type WebAuthnPolicy,
} from '@midnight-ntwrk/mn-passport-core';
import type { SignedState } from '@midnight-ntwrk/mn-passport-core/chain';
import { ascii, fromAscii, fromHex } from './bytes.js';
import { contractPoint, contractPolicy } from './deploy/birth.js';
import { LEGACY_ACTIVATION_CIRCUIT } from './deploy/plan.js';
import {
  holdsBootSecret,
  loadRecord,
  writeRecord,
  type SignedBirthRecord,
} from './deploy/record.js';

const POINTER = 'passport:account:v1';

/** The fields of the ACC ledger that a lookup reads. The compiled module decodes them. */
export interface AccountLedger {
  readonly booted: boolean;
  readonly device_epoch: bigint;
  readonly auth_nonce: bigint;
  readonly devices: { member(entry: Uint8Array): boolean };
}

/** The parts of the compiled ACC module that a lookup runs. */
export interface AccLookupModule {
  ledger(stateBytes: Uint8Array): AccountLedger;
  readonly pureCircuits: {
    derive_device_entry_with_p256(
      self: { readonly bytes: Uint8Array },
      pk: ReturnType<typeof contractPoint>,
      policy: ReturnType<typeof contractPolicy>,
      epoch: bigint,
      counter: bigint,
    ): Uint8Array;
  };
}

export type AccountLookup =
  | { readonly state: 'none' }
  | {
      readonly state: 'deploying';
      readonly record: SignedBirthRecord;
      /** What a resume does next. `register` and `activate` each need a tap. */
      readonly step: 'deploy' | 'register' | 'activate' | 'update';
    }
  | {
      readonly state: 'ready';
      readonly record: SignedBirthRecord;
      /** With status `unsupported`, build no call for this account. */
      readonly binding: Identified;
      /** The use counter of this passkey's device entry, for its next signature. */
      readonly useCounter: bigint;
    };

/** A deploy would make a second account on this device. */
export class AccountExistsError extends PassportError {
  readonly _tag = 'AccountExistsError';
  readonly code = 'ACCOUNT_EXISTS';
  readonly address: string;

  constructor(address: string) {
    super(`This device already has the account ${address}.`);
    this.name = 'AccountExistsError';
    this.address = address;
  }
}

/** The account on chain holds this passkey as no device. */
export class AccountMismatchError extends PassportError {
  readonly _tag = 'AccountMismatchError';
  readonly code = 'ACCOUNT_MISMATCH';

  constructor() {
    super('The account on chain does not hold this passkey as a device.');
    this.name = 'AccountMismatchError';
  }
}

async function pointer(store: LocalStore): Promise<string | undefined> {
  const bytes = await store.get(POINTER);
  return bytes === undefined ? undefined : fromAscii(bytes);
}

/** Run it before the passkey is made, so that a second birth costs no prompt. */
export async function assertNoAccount(store: LocalStore): Promise<void> {
  const address = await pointer(store);
  if (address !== undefined) throw new AccountExistsError(address);
}

/**
 * Saves the record and claims its account for this device, so a reload keeps the birth. A record
 * of another claimed account rejects. A stored record of the same account is replaced.
 */
export async function saveRecord(store: LocalStore, record: SignedBirthRecord): Promise<void> {
  const address = await pointer(store);
  if (address !== undefined && address !== record.address) throw new AccountExistsError(address);
  // The record goes first, so a pointer always has a record.
  await writeRecord(store, record);
  await store.set(POINTER, ascii(record.address));
}

export interface LookupOptions extends BindingSource {
  readonly store: LocalStore;
  /** An unreachable source rejects. It never reads as "no account". */
  readonly indexer: Indexer;
  readonly module: AccLookupModule;
}

/**
 * This device's account: the local record, confirmed on chain. Sends nothing. An account that
 * matches no build, or more than one, rejects with the registry's error.
 */
export function lookupAccount(options: LookupOptions): Promise<AccountLookup> {
  return lookupWith(options, (onChain) => identifyBinding(onChain, options.readFor));
}

/** Not exported from the package. A test gives its own build table through `identify`. */
export async function lookupWith(
  options: Omit<LookupOptions, 'readFor'>,
  identify: (onChain: ReadonlyMap<string, string>) => Promise<Identified>,
): Promise<AccountLookup> {
  const address = await pointer(options.store);
  if (address === undefined) return { state: 'none' };
  const record = await loadRecord(options.store, address);
  if (record === undefined) return { state: 'none' };
  const state = await options.indexer.contractState(address);
  if (state === undefined) return { state: 'deploying', record, step: 'deploy' };

  const binding = await identify(await readDeployedCircuits(state.bytes));
  if (binding.arms.p256 === 'absent') throw new AccountMismatchError();
  const passkey = record.passkey;
  if (passkey === undefined) return { state: 'deploying', record, step: 'register' };
  const ledger = options.module.ledger(state.bytes);
  if (!ledger.booted) return { state: 'deploying', record, step: 'activate' };
  // The p256 arm also holds the legacy activation, which no birth deploys.
  const { missing } = binding;
  // A resume adds only what its stored plan names. An older plan has no grant-spend set.
  const planned = new Set(record.plan.updates.flat());
  const lacking = [
    ...missing.shared,
    ...missing.p256,
    ...[...missing.jubjub, ...missing.k256].filter((c) => planned.has(c)),
  ].filter((c) => c !== LEGACY_ACTIVATION_CIRCUIT);
  // A run drops the boot secret once the activation is final, so it is not done until then.
  if (lacking.length > 0 || holdsBootSecret(record)) {
    return { state: 'deploying', record, step: 'update' };
  }

  const useCounter = ledgerUseCounter(
    options.module,
    {
      address,
      publicKey: fromHex(passkey.publicKey),
      policy: { rpIdHash: fromHex(record.policy.rpIdHash), origin: record.policy.origin },
    },
    ledger,
  );
  if (useCounter === undefined) throw new AccountMismatchError();
  return { state: 'ready', record, binding, useCounter };
}

export const ledgerUseCounter = (
  module: Pick<AccLookupModule, 'pureCircuits'>,
  passkey: Parameters<typeof liveUseCounter>[1],
  ledger: AccountLedger,
): bigint | undefined =>
  liveUseCounter(module, passkey, {
    authNonce: ledger.auth_nonce,
    deviceEpoch: ledger.device_epoch,
    devices: ledger.devices,
  });

/** The use counter of the passkey's live device entry, or `undefined` when it has none. */
export function liveUseCounter(
  module: Pick<AccLookupModule, 'pureCircuits'>,
  passkey: {
    readonly address: string;
    readonly publicKey: Uint8Array;
    readonly policy: WebAuthnPolicy;
  },
  state: Pick<SignedState, 'authNonce' | 'deviceEpoch' | 'devices'>,
): bigint | undefined {
  const pk = contractPoint(passkey.publicKey);
  const policy = contractPolicy(passkey.policy);
  const self = { bytes: fromHex(passkey.address) };
  return liveCounter(state, (counter) =>
    module.pureCircuits.derive_device_entry_with_p256(self, pk, policy, state.deviceEpoch, counter),
  );
}

/** The use counter whose entry in the ledger's epoch is live, or `undefined`. */
export function liveCounter(
  state: Pick<SignedState, 'authNonce' | 'devices'>,
  entryAt: (counter: bigint) => Uint8Array,
): bigint | undefined {
  // Each signature moves the entry's counter and `auth_nonce` together, so a live counter is at
  // most `auth_nonce`. The search starts there.
  for (let counter = state.authNonce; counter >= 0n; counter--) {
    if (state.devices.member(entryAt(counter))) return counter;
  }
  return undefined;
}
