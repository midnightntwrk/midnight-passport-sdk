import { PassportError } from './passport-error.js';

export interface ShieldedAddress {
  readonly kind: 'shielded';
  readonly coinPublicKey: Uint8Array;
  readonly encryptionPublicKey: Uint8Array;
}

export interface UnshieldedAddress {
  readonly kind: 'unshielded';
  readonly address: Uint8Array;
}

/** `account`: a contract address, which takes a deposit and never a payment to an address. */
export type AddressErrorReason = 'malformed' | 'network' | 'kind' | 'account';

const MESSAGES: Readonly<Record<AddressErrorReason, string>> = {
  malformed: 'The text is not a Midnight address.',
  network: 'The address is for another network.',
  kind: 'The address is not of the kind that this payment needs.',
  account:
    'The address is an account contract. Pay an account with a deposit (pay another Passport).',
};

export class AddressError extends PassportError {
  readonly _tag = 'AddressError';
  readonly code = 'ADDRESS_INVALID';
  readonly reason: AddressErrorReason;

  constructor(reason: AddressErrorReason) {
    super(MESSAGES[reason]);
    this.name = 'AddressError';
    this.reason = reason;
  }
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32M = 0x2bc830a3;
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;
const KEY = 32;
const TYPES = { shielded: 'shield-addr', unshielded: 'addr' } as const;

function polymod(values: readonly number[]): number {
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ value;
    GENERATORS.forEach((g, bit) => {
      if ((top >>> bit) & 1) check ^= g;
    });
  }
  return check >>> 0;
}

function expand(prefix: string): number[] {
  const codes = Array.from({ length: prefix.length }, (_, i) => prefix.charCodeAt(i));
  return [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
}

// BIP-350 with no length limit: a shielded address is 133 characters or more.
function decode(text: string): { prefix: string; bytes: Uint8Array } | undefined {
  const lower = text.toLowerCase();
  if (text !== lower && text !== text.toUpperCase()) return undefined;
  const split = lower.lastIndexOf('1');
  if (split < 1 || lower.length - split - 1 < 6) return undefined;
  const prefix = lower.slice(0, split);
  const words: number[] = [];
  for (const letter of lower.slice(split + 1)) {
    const word = CHARSET.indexOf(letter);
    if (word < 0) return undefined;
    words.push(word);
  }
  if (!/^[\x21-\x7e]*$/.test(prefix)) return undefined;
  if (polymod([...expand(prefix), ...words]) !== BECH32M) return undefined;
  const bytes: number[] = [];
  let carry = 0;
  let bits = 0;
  for (const word of words.slice(0, -6)) {
    carry = ((carry << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((carry >> bits) & 0xff);
    }
  }
  if (bits >= 5 || (carry & ((1 << bits) - 1)) !== 0) return undefined;
  return { prefix, bytes: Uint8Array.from(bytes) };
}

/**
 * Reads a wallet address of the kind `want` on `networkId` (`mainnet` has no network segment).
 * Throws `AddressError`.
 */
export function parsePaymentAddress(
  text: string,
  networkId: string,
  want: 'shielded',
): ShieldedAddress;
export function parsePaymentAddress(
  text: string,
  networkId: string,
  want: 'unshielded',
): UnshieldedAddress;
export function parsePaymentAddress(
  text: string,
  networkId: string,
  want: 'shielded' | 'unshielded',
): ShieldedAddress | UnshieldedAddress;
export function parsePaymentAddress(
  text: string,
  networkId: string,
  want: 'shielded' | 'unshielded',
): ShieldedAddress | UnshieldedAddress {
  if (typeof text !== 'string') throw new AddressError('malformed');
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(text)) throw new AddressError('account');
  const decoded = decode(text);
  if (decoded === undefined) throw new AddressError('malformed');
  const [head, type, network, ...rest] = decoded.prefix.split('_');
  if (head !== 'mn' || type === undefined || rest.length > 0) throw new AddressError('malformed');
  if (type !== TYPES[want]) throw new AddressError('kind');
  if (network !== (networkId === 'mainnet' ? undefined : networkId)) {
    throw new AddressError('network');
  }
  const { bytes } = decoded;
  if (want === 'unshielded') {
    if (bytes.length !== KEY) throw new AddressError('malformed');
    return { kind: 'unshielded', address: bytes };
  }
  if (bytes.length !== 2 * KEY) throw new AddressError('malformed');
  return {
    kind: 'shielded',
    coinPublicKey: bytes.slice(0, KEY),
    encryptionPublicKey: bytes.slice(KEY),
  };
}

/** The wallet's spelling of `address` on `networkId`, as the wallet SDK writes it. */
export function encodePaymentAddress(
  address: ShieldedAddress | UnshieldedAddress,
  networkId: string,
): string {
  const bytes =
    address.kind === 'shielded'
      ? [...address.coinPublicKey, ...address.encryptionPublicKey]
      : [...address.address];
  const prefix = ['mn', TYPES[address.kind], ...(networkId === 'mainnet' ? [] : [networkId])].join(
    '_',
  );
  const words: number[] = [];
  let carry = 0;
  let bits = 0;
  for (const byte of bytes) {
    carry = (carry << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((carry >> bits) & 31);
    }
  }
  if (bits > 0) words.push((carry << (5 - bits)) & 31);
  const check = polymod([...expand(prefix), ...words, 0, 0, 0, 0, 0, 0]) ^ BECH32M;
  for (let i = 0; i < 6; i++) words.push((check >>> (5 * (5 - i))) & 31);
  return `${prefix}1${words.map((w) => CHARSET.charAt(w)).join('')}`;
}
