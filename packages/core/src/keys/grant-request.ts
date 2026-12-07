import { jubjub } from '@noble/curves/misc.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  GRANT_REQUEST_MAX_LIFETIME_SECONDS,
  agentBinding,
  decodeGrantProof,
  decodeGrantRequest,
  verifyBrowserOriginProof,
} from '@midnight-ntwrk/mn-passport-protocol';
import type {
  AgentGrantRequest,
  BrowserGrantRequest,
  GrantRequestError,
} from '@midnight-ntwrk/mn-passport-protocol';
import { concat } from '../bytes.js';
import { fromHex } from '../hex.js';
import type { CallOptions } from '../seams/common.js';
import type { KeyProvider } from '../seams/key-provider.js';
import { host } from '../service-url.js';
import {
  JUBJUB_GENERATOR,
  JUBJUB_ORDER,
  bigEndian,
  littleEndian,
  randomJubjubScalar,
  swapPointEndian,
} from './challenge.js';

export type AgentGrantRequestCheck =
  | { readonly ok: true; readonly request: AgentGrantRequest }
  | { readonly ok: false; readonly error: GrantRequestError };

export type BrowserGrantRequestCheck =
  | {
      readonly ok: true;
      readonly request: BrowserGrantRequest;
      readonly digest: Uint8Array;
      /** The `rp_id_hash` that the grant commits: zero for a JubJub grantee. */
      readonly rpIdHash: Uint8Array;
    }
  | { readonly ok: false; readonly error: GrantRequestError };

type Point = ReturnType<typeof jubjub.Point.fromAffine>;

const CURVE = jubjub.Point.CURVE();

// Canonical coordinates, on the curve, and in the prime-order subgroup, so not small order.
function subgroupPoint(wire: Uint8Array): Point | undefined {
  const x = littleEndian(wire.subarray(0, 32));
  const y = littleEndian(wire.subarray(32, 64));
  const { p, a, d } = CURVE;
  if (x >= p || y >= p) return undefined;
  const x2 = (x * x) % p;
  const y2 = (y * y) % p;
  if ((a * x2 + y2 - 1n - ((d * x2) % p) * y2) % p !== 0n) return undefined;
  const point = jubjub.Point.fromAffine({ x, y });
  return point.is0() || !point.isTorsionFree() ? undefined : point;
}

/**
 * `c = int_le(SHA-256(R || pk || digest)) mod r_J` and `s·G == R + c·pk`. `publicKey` is 64 bytes
 * and `signature` 96, both little-endian.
 */
export function jubjubDigestSignatureValid(
  publicKey: Uint8Array,
  digest: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.length !== 64 || signature.length !== 96) return false;
  const key = subgroupPoint(publicKey);
  const nonceCommitment = subgroupPoint(signature.subarray(0, 64));
  const s = littleEndian(signature.subarray(64));
  if (key === undefined || nonceCommitment === undefined || s >= JUBJUB_ORDER) return false;
  const c =
    littleEndian(sha256(concat(signature.subarray(0, 64), publicKey, digest))) % JUBJUB_ORDER;
  // Public scalars only, and either may be 0, which `multiply` refuses.
  return JUBJUB_GENERATOR.multiplyUnsafe(s).equals(nonceCommitment.add(key.multiplyUnsafe(c)));
}

const le32 = (value: bigint): Uint8Array =>
  Uint8Array.from({ length: 32 }, (_, i) => Number((value >> BigInt(8 * i)) & 0xffn));
const wire = (point: Point): Uint8Array => {
  const { x, y } = point.toAffine();
  return concat(le32(x), le32(y));
};

function jubjubScalar(secretKey: Uint8Array): bigint {
  const sk = bigEndian(secretKey);
  if (secretKey.length !== 32 || sk === 0n || sk >= JUBJUB_ORDER) {
    throw new RangeError('secretKey must be a JubJub scalar from 1 to r - 1.');
  }
  return sk;
}

/** The wire form of the key: `x || y`, each 32 bytes little-endian. `secretKey` is big-endian. */
export function jubjubWireKey(secretKey: Uint8Array): Uint8Array {
  return wire(JUBJUB_GENERATOR.multiply(jubjubScalar(secretKey)));
}

/** The signature that `jubjubDigestSignatureValid` checks, with a fresh nonce from `random`. */
export function jubjubDigestSign(
  secretKey: Uint8Array,
  digest: Uint8Array,
  random: (length: number) => Uint8Array,
): Uint8Array {
  const sk = jubjubScalar(secretKey);
  const k = randomJubjubScalar(random);
  const nonceCommitment = wire(JUBJUB_GENERATOR.multiply(k));
  const publicKey = wire(JUBJUB_GENERATOR.multiply(sk));
  const c = littleEndian(sha256(concat(nonceCommitment, publicKey, digest))) % JUBJUB_ORDER;
  return concat(nonceCommitment, le32((k + c * sk) % JUBJUB_ORDER));
}

/** The signature that `jubjubDigestSignatureValid` checks, made through the key seam. */
export async function signGrantDigest(
  key: KeyProvider & { readonly scheme: 'jubjub' },
  digest: Uint8Array,
  options?: CallOptions,
): Promise<Uint8Array> {
  const publicKey = swapPointEndian(await key.publicKey(options));
  const signed = await key.sign(
    {
      // A request signature has no account, so no `auth_nonce` and no grinding.
      authNonce: 0n,
      bind: (commitment) => {
        const hashed = sha256(concat(swapPointEndian(commitment), publicKey, digest));
        return { bytes: le32(littleEndian(hashed) % JUBJUB_ORDER), grindNonce: 0n };
      },
    },
    options,
  );
  if (signed.scheme !== 'jubjub') throw new TypeError('The key gave another scheme.');
  return concat(swapPointEndian(signed.commitment), Uint8Array.from(signed.response).reverse());
}

// Each comparison is false for a NaN `now`, so a NaN is outside.
const inWindow = ({ iat, exp }: { iat: number; exp: number }, now: number): boolean =>
  exp - iat <= GRANT_REQUEST_MAX_LIFETIME_SECONDS && now >= iat && now <= exp;

/**
 * Reads a browser request as received, checks its window at `now` (UNIX seconds), and checks its
 * possession proof: a WebAuthn assertion for a p256 grantee, the key signature for a JubJub one.
 * `referrer` is `document.referrer` as the page read it on arrival: a request that another origin,
 * or no origin, sent is `origin_mismatch`. The caller still checks `aud`, `nonce` replay, `chain`,
 * and the account.
 */
export function checkBrowserGrantRequest(
  request: string,
  proof: string,
  now: number,
  referrer: string,
): BrowserGrantRequestCheck {
  const checked = verifyBrowserOriginProof(request, proof);
  if (!checked.ok) return checked;
  const { request: grant, digest, rpIdHash, keySignature } = checked;
  if (!inWindow(grant, now)) return { ok: false, error: 'invalid_request' };
  // A proof shows the key, not the origin: anyone can sign a request that names any origin.
  if (host.URL.parse(referrer)?.origin !== grant.client_id) {
    return { ok: false, error: 'origin_mismatch' };
  }
  if (keySignature !== undefined) {
    const key = fromHex(grant.grantee.pk);
    if (key === undefined || !jubjubDigestSignatureValid(key, digest, keySignature)) {
      return { ok: false, error: 'invalid_proof' };
    }
  }
  return { ok: true, request: grant, digest, rpIdHash };
}

/**
 * Reads an agent request as received and checks its window at `now` (UNIX seconds) and the
 * agent key's self-signature. The caller refuses a `nonce` that it saw before the request's `exp`.
 */
export function checkAgentGrantRequest(
  request: string,
  proof: string,
  now: number,
): AgentGrantRequestCheck {
  const decoded = decodeGrantRequest(request, agentBinding);
  if (!decoded.ok) return decoded;
  const signed = decodeGrantProof(proof);
  if (!signed.ok) return signed;
  const { grantee } = decoded.request;
  if (!inWindow(decoded.request, now)) return { ok: false, error: 'invalid_request' };
  if (signed.proof.type !== 'signature') return { ok: false, error: 'invalid_proof' };
  const key = fromHex(grantee.pk);
  const signature = fromHex(signed.proof.key_signature);
  if (
    key === undefined ||
    signature === undefined ||
    !jubjubDigestSignatureValid(key, decoded.digest, signature)
  ) {
    return { ok: false, error: 'invalid_proof' };
  }
  return { ok: true, request: decoded.request };
}
