import { encodePaymentAddress, parsePaymentAddress } from '../address.js';
import { fromHex, toHex } from '../hex.js';
import { PassportError } from '../passport-error.js';
import type { UnshieldedOutput } from '../seams/indexer.js';
import type { DeviceKey, DeviceKeys, LocalStore, Platform } from '../seams/platform.js';
import type { ProvenTransaction } from '../seams/transaction.js';

declare const crypto: {
  readonly subtle: {
    encrypt(
      algorithm: {
        readonly name: 'AES-GCM';
        readonly iv: Uint8Array;
        readonly additionalData: Uint8Array;
      },
      key: DeviceKey,
      data: Uint8Array,
    ): Promise<ArrayBuffer>;
    decrypt(
      algorithm: {
        readonly name: 'AES-GCM';
        readonly iv: Uint8Array;
        readonly additionalData: Uint8Array;
      },
      key: DeviceKey,
      data: Uint8Array,
    ): Promise<ArrayBuffer>;
  };
};

/** The wallet key of an open relayed payment is gone, so its value cannot move on. */
export class RelayKeyLostError extends PassportError {
  readonly _tag = 'RelayKeyLostError';
  readonly code = 'RELAY_KEY_LOST';
  readonly payment: string;

  constructor(payment: string) {
    super('The wallet key of this payment is not on this device.');
    this.name = 'RelayKeyLostError';
    this.payment = payment;
  }
}

/** An account payment needs a platform with device keys. Nothing was sent. */
export class DeviceKeysMissingError extends PassportError {
  readonly _tag = 'DeviceKeysMissingError';
  readonly code = 'DEVICE_KEYS_MISSING';

  constructor() {
    super('This platform cannot keep a device key, so it cannot pay an account.');
    this.name = 'DeviceKeysMissingError';
  }
}

export interface RelayWallet {
  /** A BIP-340 secret key. */
  readonly key: Uint8Array;
  readonly address: string;
}

export type RelayPlatform = Pick<Platform, 'randomBytes'> & { readonly deviceKeys: DeviceKeys };

const DEVICE_KEY = 'relay-wallets';
const IV_LENGTH = 12;

const addressBytes = (network: string, address: string): Uint8Array =>
  parsePaymentAddress(address, network, 'unshielded').address;
// A store key holds at most 120 bytes.
const keyOf = (network: string, address: string): string =>
  `relay-key:${network}:${toHex(addressBytes(network, address))}`;

async function walletOf(key: Uint8Array, network: string): Promise<RelayWallet> {
  const ledger = await import('@midnightntwrk/ledger-v9');
  const owner = ledger.signatureVerifyingKey(ledger.signingKeyFromBip340(key));
  const address = fromHex(ledger.addressFromKey(owner));
  if (address === undefined) throw new RangeError('The ledger gave an address that is not hex.');
  return { key, address: encodePaymentAddress({ kind: 'unshielded', address }, network) };
}

export function newRelayWallet(platform: RelayPlatform, network: string): Promise<RelayWallet> {
  return walletOf(platform.randomBytes(32), network);
}

/** Call before the wallet can receive anything. Only the sealed key reaches the store. */
export async function saveRelayWallet(
  local: LocalStore,
  platform: RelayPlatform,
  network: string,
  wallet: RelayWallet,
): Promise<void> {
  const device =
    (await platform.deviceKeys.get(DEVICE_KEY)) ?? (await platform.deviceKeys.create(DEVICE_KEY));
  const iv = platform.randomBytes(IV_LENGTH);
  const additionalData = addressBytes(network, wallet.address);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, device, wallet.key),
  );
  const bytes = new Uint8Array(IV_LENGTH + sealed.length);
  bytes.set(iv);
  bytes.set(sealed, IV_LENGTH);
  await local.set(keyOf(network, wallet.address), bytes);
}

/** `undefined` when the store or the device does not hold the key. */
export async function loadRelayWallet(
  local: LocalStore,
  platform: RelayPlatform,
  network: string,
  address: string,
): Promise<RelayWallet | undefined> {
  const bytes = await local.get(keyOf(network, address));
  const device = await platform.deviceKeys.get(DEVICE_KEY);
  if (bytes === undefined || device === undefined || bytes.length <= IV_LENGTH) return undefined;
  const algorithm = {
    name: 'AES-GCM',
    iv: bytes.slice(0, IV_LENGTH),
    additionalData: addressBytes(network, address),
  } as const;
  const key = await crypto.subtle.decrypt(algorithm, device, bytes.slice(IV_LENGTH)).then(
    (plain) => new Uint8Array(plain),
    () => undefined,
  );
  if (key === undefined) return undefined;
  const wallet = await walletOf(key, network);
  return wallet.address === address ? wallet : undefined;
}

export function dropRelayWallet(
  local: LocalStore,
  network: string,
  address: string,
): Promise<void> {
  return local.delete(keyOf(network, address));
}

/**
 * Puts `coin` into the offer of the part that takes unshielded value, and signs it with the
 * wallet. Only the whole coin fits: the deposit must take exactly its value and color.
 */
export async function attachWalletInput(
  tx: ProvenTransaction,
  wallet: RelayWallet,
  coin: UnshieldedOutput,
): Promise<ProvenTransaction> {
  const ledger = await import('@midnightntwrk/ledger-v9');
  const proven = ledger.Transaction.deserialize('signature', 'proof', 'pre-binding', tx.bytes);
  const intents = proven.intents;
  if (intents === undefined) throw new RangeError('The deposit has no intent.');
  // Segment 0 is the guaranteed part of every intent; any other is one intent's fallible part.
  const segments = [...intents.keys(), 0];
  const short = segments.flatMap((segment) =>
    [...proven.imbalances(segment)]
      .filter(([token, value]) => token.tag === 'unshielded' && value !== 0n)
      .map(([token, value]) => ({ segment, token, value })),
  );
  const [need] = short;
  if (short.length !== 1 || need === undefined) {
    throw new RangeError('The deposit does not take unshielded value in one part.');
  }
  if (
    need.value !== -coin.value ||
    need.token.tag !== 'unshielded' ||
    need.token.raw !== coin.color
  ) {
    throw new RangeError('The deposit does not take the whole wallet coin.');
  }
  const target = need.segment === 0 ? segments[0] : need.segment;
  const intent = target === undefined ? undefined : intents.get(target);
  if (target === undefined || intent === undefined) throw new RangeError('No intent takes it.');
  const key = ledger.signingKeyFromBip340(wallet.key);
  const part = need.segment === 0 ? 'guaranteedUnshieldedOffer' : 'fallibleUnshieldedOffer';
  const before = intent[part];
  // Each input needs its own signature, so only an offer with no inputs can take this one.
  if (before && before.inputs.length > 0)
    throw new RangeError('The deposit already spends a coin.');
  const spend = {
    value: coin.value,
    owner: ledger.signatureVerifyingKey(key),
    type: coin.color,
    intentHash: coin.intentHash,
    outputNo: coin.outputNo,
  };
  const offer = ledger.UnshieldedOffer.new([spend], before?.outputs ?? [], []);
  intent[part] = offer;
  // The signed data covers the offer's inputs, so the offer goes in before the signature.
  const signature = new ledger.SignatureEnabled(ledger.signData(key, intent.signatureData(target)));
  intent[part] = offer.addSignatures([signature]);
  proven.intents = intents.set(target, intent);
  return { stage: 'proven', bytes: proven.serialize() };
}
