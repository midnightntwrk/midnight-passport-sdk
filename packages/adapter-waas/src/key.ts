import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  PassportError,
  envelopeDigest,
  type CallOptions,
  type KeyProvider,
} from '@midnight-ntwrk/mn-passport-core';
import { withCall, type Step, type WaasClient } from './client.js';

/** The provider's signature does not come from the wallet's key over the envelope 0 digest. */
export class WaasSignatureError extends PassportError {
  readonly _tag = 'WaasSignatureError';
  readonly code = 'WAAS_BAD_SIGNATURE';

  constructor() {
    super('The provider signature does not match the wallet.');
    this.name = 'WaasSignatureError';
  }
}

export type WaasKeyProvider = KeyProvider & { readonly scheme: 'k256'; readonly envelope: 0 };

// A circuit challenge is a hash output too, so no real challenge equals this probe.
const PROBE = sha256(utf8ToBytes('mn-passport/waas/public-key'));

const evmAddress = (uncompressed: Uint8Array): string =>
  `0x${bytesToHex(keccak_256(uncompressed.slice(1)).slice(-20))}`;

/** Each call can prompt the user. `publicKey` signs a fixed probe once and keeps the key. */
export function createWaasKeyProvider<W extends { readonly address: string }>(
  client: WaasClient<W>,
): WaasKeyProvider {
  let publicKey: Uint8Array | undefined;

  // Returns r and s. The provider adds v, which the circuit does not take.
  const rawSign = async (challenge: Uint8Array, step: Step): Promise<Uint8Array> => {
    const { signature } = await step(() =>
      client.waas.signRawMessage({
        message: bytesToHex(envelopeDigest(0, challenge)),
        rawSign: { payload: bytesToHex(challenge), hashFunction: 'sha256' },
        walletAccount: client.walletAccount,
      }),
    );
    const hex = signature.replace(/^0x/, '');
    if (!/^[0-9a-f]{130}$/i.test(hex)) throw new WaasSignatureError();
    return hexToBytes(hex).slice(0, 64);
  };

  // Returns the wallet's key, or throws when the signature is from another key.
  const recover = (challenge: Uint8Array, signature: Uint8Array): Uint8Array => {
    const digest = envelopeDigest(0, challenge);
    const wallet = client.walletAccount.address.toLowerCase();
    // The provider's v is not trusted, so both recovery bits are tried.
    for (const bit of [0, 1]) {
      let point: Uint8Array;
      try {
        point = secp256k1.Signature.fromBytes(signature, 'compact')
          .addRecoveryBit(bit)
          .recoverPublicKey(digest)
          .toBytes(false);
      } catch {
        continue;
      }
      if (evmAddress(point) === wallet) return point.slice(1);
    }
    throw new WaasSignatureError();
  };

  return {
    scheme: 'k256',
    envelope: 0,
    publicKey: (options?: CallOptions) =>
      withCall(options?.signal, async (step) => {
        publicKey ??= recover(PROBE, await rawSign(PROBE, step));
        return publicKey.slice();
      }),
    sign: (challenge: Uint8Array, options?: CallOptions) =>
      withCall(options?.signal, async (step) => {
        const signature = await rawSign(challenge, step);
        recover(challenge, signature);
        return { scheme: 'k256', envelope: 0, signature };
      }),
  };
}
