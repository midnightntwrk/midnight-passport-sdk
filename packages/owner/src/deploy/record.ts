import { PassportError, type LocalStore } from '@midnight-ntwrk/mn-passport-core';
import { ascii, fromAscii } from '../bytes.js';
import type { BirthPlan } from './plan.js';

/** Everything a resume needs. It holds public data and ciphertext only. */
export interface BirthRecord {
  readonly version: 1;
  readonly networkId: string;
  readonly address: string;
  /** Hex of an unproven transaction that holds the deploy. The deploy keeps its nonce, so the address holds. */
  readonly deploy: string;
  readonly plan: BirthPlan;
  /** The BIP-340 committee key and its PRF wrap. */
  readonly authority: { readonly publicKey: string; readonly wrap: string };
  readonly passkey: {
    readonly credentialId: string;
    /** Hex of `x ‖ y`. */
    readonly publicKey: string;
    readonly rpIdHash: string;
    readonly origin: string;
  };
  /** Hex. Dropped once activation lands. */
  readonly salt: string | undefined;
  readonly viewing: { readonly publicKey: string; readonly wrap: string };
  /** The last paid transaction, until it lands or its TTL passes. */
  readonly inFlight: { readonly id: string; readonly notAfter: number } | undefined;
}

/** A mode 1 birth. Each wrap is under the device key until the passkey exists, then under its PRF. */
export interface SignedBirthRecord {
  readonly version: 2;
  readonly networkId: string;
  readonly address: string;
  readonly deploy: string;
  readonly plan: BirthPlan;
  /** Hex of the network domain that the constructor sealed. */
  readonly network: string;
  readonly boot: string;
  readonly policy: { readonly rpIdHash: string; readonly origin: string };
  /** The name of the device key. `undefined` once the PRF wraps replace its wraps. */
  readonly deviceKey: string | undefined;
  /** A device key that the PRF wraps replaced, until it is deleted. */
  readonly staleDeviceKey: string | undefined;
  readonly authority: { readonly publicKey: string; readonly wrap: string };
  readonly viewing: { readonly publicKey: string; readonly wrap: string };
  /** The public key is hex of `x ‖ y`. The wrap is dropped once the activation is final. */
  readonly temporary: { readonly publicKey: string; readonly wrap: string | undefined };
  /** `undefined` until the passkey is registered. */
  readonly passkey: { readonly credentialId: string; readonly publicKey: string } | undefined;
  /** `true` from just before the passkey create until its record is saved. */
  readonly registering: true | undefined;
  /** Stored before the activation is proved. Dropped with the temporary wrap. */
  readonly approval: ActivationApproval | undefined;
  readonly inFlight: { readonly id: string; readonly notAfter: number } | undefined;
}

/**
 * Both signatures of the activation. It holds no secret, and a retry sends it again with no
 * prompt. A new signature would need a new nonce.
 */
export interface ActivationApproval {
  /** Hex of the activation intent. */
  readonly intent: string;
  /** Hex of the checked passkey assertion. The signature is `r ‖ s`. */
  readonly assertion: {
    readonly authenticatorData: string;
    readonly clientDataJSON: string;
    readonly signature: string;
  };
  /** The temporary signature, each number in decimal. */
  readonly temporary: {
    readonly sigR: { readonly x: string; readonly y: string };
    readonly sigS: string;
    readonly grindNonce: string;
  };
}

export type AnyBirthRecord = BirthRecord | SignedBirthRecord;

// The boot secret activates the account once. A reorg can undo an activation that is not final.
export const holdsBootSecret = (record: AnyBirthRecord): boolean =>
  record.version === 1 ? record.salt !== undefined : record.temporary.wrap !== undefined;

export class DeployRecordInvalidError extends PassportError {
  readonly _tag = 'DeployRecordInvalidError';
  readonly code = 'DEPLOY_RECORD_INVALID';

  constructor() {
    super('The stored deploy record cannot be read.');
    this.name = 'DeployRecordInvalidError';
  }
}

const HEX = /^(?:[0-9a-f]{2})*$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const isHex = (value: unknown): value is string => typeof value === 'string' && HEX.test(value);
const isWrapped = (value: unknown): boolean =>
  isObject(value) && isHex(value.publicKey) && isHex(value.wrap);
const isNames = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((name) => typeof name === 'string');

const isDecimal = (value: unknown): boolean => typeof value === 'string' && /^\d+$/.test(value);

function isApproval(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { assertion, temporary } = value;
  return (
    isHex(value.intent) &&
    isObject(assertion) &&
    isHex(assertion.authenticatorData) &&
    isHex(assertion.clientDataJSON) &&
    isHex(assertion.signature) &&
    isObject(temporary) &&
    isObject(temporary.sigR) &&
    isDecimal(temporary.sigR.x) &&
    isDecimal(temporary.sigR.y) &&
    isDecimal(temporary.sigS) &&
    isDecimal(temporary.grindNonce)
  );
}

const isPolicy = (value: unknown): boolean =>
  isObject(value) && isHex(value.rpIdHash) && typeof value.origin === 'string';

// The fields that both versions share.
function isBase(value: Record<string, unknown>): boolean {
  const { plan, authority, viewing, inFlight } = value;
  return (
    typeof value.networkId === 'string' &&
    isHex(value.address) &&
    isHex(value.deploy) &&
    isWrapped(authority) &&
    isWrapped(viewing) &&
    isObject(plan) &&
    isNames(plan.waveOne) &&
    Array.isArray(plan.updates) &&
    plan.updates.every(isNames) &&
    (inFlight === undefined ||
      (isObject(inFlight) &&
        typeof inFlight.id === 'string' &&
        typeof inFlight.notAfter === 'number'))
  );
}

function isRecord(value: unknown): value is AnyBirthRecord {
  if (!isObject(value) || !isBase(value)) return false;
  const { passkey } = value;
  if (value.version === 1) {
    return (
      (value.salt === undefined || isHex(value.salt)) &&
      isPolicy(passkey) &&
      isObject(passkey) &&
      isHex(passkey.credentialId) &&
      isHex(passkey.publicKey)
    );
  }
  return (
    value.version === 2 &&
    isHex(value.network) &&
    isHex(value.boot) &&
    isPolicy(value.policy) &&
    (value.deviceKey === undefined || typeof value.deviceKey === 'string') &&
    (value.staleDeviceKey === undefined || typeof value.staleDeviceKey === 'string') &&
    isObject(value.temporary) &&
    isHex(value.temporary.publicKey) &&
    (value.temporary.wrap === undefined || isHex(value.temporary.wrap)) &&
    (value.registering === undefined || value.registering === true) &&
    (value.approval === undefined || isApproval(value.approval)) &&
    (passkey === undefined ||
      (isObject(passkey) && isHex(passkey.credentialId) && isHex(passkey.publicKey)))
  );
}

const storeKey = (address: string): string => `deploy:${address}`;

/** Claims no account. `saveRecord` does. */
export async function writeRecord(store: LocalStore, record: AnyBirthRecord): Promise<void> {
  await store.set(storeKey(record.address), ascii(JSON.stringify(record)));
}

/** `undefined` when no record exists for `address`. */
export async function loadRecord(
  store: LocalStore,
  address: string,
): Promise<AnyBirthRecord | undefined> {
  const bytes = await store.get(storeKey(address));
  if (bytes === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(fromAscii(bytes));
  } catch {
    throw new DeployRecordInvalidError();
  }
  if (!isRecord(value) || value.address !== address) throw new DeployRecordInvalidError();
  return value;
}
