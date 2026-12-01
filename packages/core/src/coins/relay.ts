import { encodePaymentAddress, parsePaymentAddress } from '../address.js';
import { fromHex, toHex } from '../hex.js';
import { PassportError } from '../passport-error.js';
import type { UnshieldedOutput } from '../seams/indexer.js';
import type { LocalStore } from '../seams/platform.js';
import type { ProvenTransaction } from '../seams/transaction.js';

declare const crypto: { getRandomValues(bytes: Uint8Array): Uint8Array };

/** The wallet key of an open relayed payment is gone, so its value cannot move on. */
export class RelayKeyLostError extends PassportError {
  readonly _tag = 'RelayKeyLostError';
  readonly code = 'RELAY_KEY_LOST';
  readonly payment: string;

  constructor(payment: string) {
    super('The wallet key of this payment is not in the local store.');
    this.name = 'RelayKeyLostError';
    this.payment = payment;
  }
}

export interface RelayWallet {
  /** A BIP-340 secret key. */
  readonly key: Uint8Array;
  readonly address: string;
}

// The store is not encrypted, so this key suits test accounts only. A store key holds at most
// 120 bytes.
const keyOf = (network: string, address: string): string =>
  `relay-key:${network}:${toHex(parsePaymentAddress(address, network, 'unshielded').address)}`;

async function walletOf(key: Uint8Array, network: string): Promise<RelayWallet> {
  const ledger = await import('@midnightntwrk/ledger-v9');
  const owner = ledger.signatureVerifyingKey(ledger.signingKeyFromBip340(key));
  const address = fromHex(ledger.addressFromKey(owner));
  if (address === undefined) throw new RangeError('The ledger gave an address that is not hex.');
  return { key, address: encodePaymentAddress({ kind: 'unshielded', address }, network) };
}

/** A new wallet, saved before it can receive anything. */
export async function newRelayWallet(local: LocalStore, network: string): Promise<RelayWallet> {
  const wallet = await walletOf(crypto.getRandomValues(new Uint8Array(32)), network);
  await local.set(keyOf(network, wallet.address), wallet.key);
  return wallet;
}

/** `undefined` when the store does not hold the key. */
export async function loadRelayWallet(
  local: LocalStore,
  network: string,
  address: string,
): Promise<RelayWallet | undefined> {
  const key = await local.get(keyOf(network, address));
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
