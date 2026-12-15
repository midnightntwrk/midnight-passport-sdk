import {
  CancelledError,
  fromHex,
  littleEndian,
  sameBytes,
  swapPointEndian,
  toHex,
  JUBJUB_ORDER,
} from '@midnight-ntwrk/mn-passport-core';
import type { GrantWithdrawalSigner } from '@midnight-ntwrk/mn-passport-core/chain';
import { GRANT_AUTH_TAG_PREFIX } from '@midnight-ntwrk/mn-passport-protocol';

const SCHEME = GRANT_AUTH_TAG_PREFIX.slice(0, -1);

/** The public key-only wallet descriptor from OWS. Never pass a seed or an owner key. */
export interface OwsGrantWallet {
  readonly id: string;
  readonly key?: {
    readonly curve: string;
    readonly bind: string;
    readonly signs: readonly string[];
    readonly publicKey: string;
  };
}

/**
 * Authorize an existing grant with OWS signTypedData. Bind credentials and vault in
 * the caller. OWS signs its own grant-request format, so this is for withdrawals only.
 */
export function owsGrantSigner(
  wallet: OwsGrantWallet,
  signTypedData: (
    id: string,
    chain: string,
    json: string,
  ) => {
    readonly signature: string;
    readonly passedThrough?: boolean;
  },
): GrantWithdrawalSigner {
  const { id, key } = wallet;
  if (key?.curve !== 'jubjub' || !key.signs.includes(SCHEME)) {
    throw new TypeError('OWS requires a JubJub grant key.');
  }
  const { bind } = key;
  const wire = fromHex(key.publicKey);
  if (wire?.length !== 64) throw new RangeError('Invalid OWS public key.');
  const pk = swapPointEndian(wire);
  return {
    async publicKey(options) {
      if (options?.signal?.aborted) throw new CancelledError('caller');
      return pk.slice();
    },
    async signWithdrawal(context, payment, options) {
      if (options?.signal?.aborted) throw new CancelledError('caller');
      const chain = `midnight:${context.networkId}`;
      if (bind !== `${chain}:${context.address}` || !sameBytes(context.publicKey, pk)) {
        throw new RangeError('The OWS key is not bound to this account and network.');
      }
      const result = signTypedData(
        id,
        chain,
        JSON.stringify({
          scheme: SCHEME,
          account: context.address,
          circuit: 'withdraw_unshielded',
          grantId: toHex(context.grantId),
          issuedAt: String(context.issuedAt),
          args: [
            { type: 'Bytes<32>', value: toHex(payment.color) },
            { type: 'Uint<128>', value: String(payment.amount) },
            { type: 'UserAddress', value: toHex(payment.recipient) },
          ],
          witnesses: [],
          nonce: String(context.nonce),
        }),
      );
      const bytes = fromHex(result.signature);
      if (
        result.passedThrough !== false ||
        bytes?.length !== 104 ||
        littleEndian(bytes.subarray(64, 96)) >= JUBJUB_ORDER
      ) {
        throw new RangeError('Invalid OWS grant authorization.');
      }
      return {
        scheme: 'jubjub',
        commitment: swapPointEndian(bytes.subarray(0, 64)),
        response: bytes.slice(64, 96).reverse(),
        grindNonce: littleEndian(bytes.subarray(96)),
      };
    },
  };
}
