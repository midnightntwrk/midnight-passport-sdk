import { jubjub } from '@noble/curves/misc.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  agentBinding,
  decodeGrantProof,
  decodeGrantRequest,
} from '@midnight-ntwrk/mn-passport-protocol';
import type { AgentGrantRequest, GrantRequestError } from '@midnight-ntwrk/mn-passport-protocol';
import { concat } from '../bytes.js';
import { fromHex } from '../hex.js';
import { JUBJUB_GENERATOR, JUBJUB_ORDER, littleEndian } from './challenge.js';

export type AgentGrantRequestCheck =
  | { readonly ok: true; readonly request: AgentGrantRequest }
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
  const { iat, exp, grantee } = decoded.request;
  // The negated form also refuses a NaN `now`.
  if (!(now >= iat && now <= exp)) return { ok: false, error: 'invalid_request' };
  const key = fromHex(grantee.pk);
  const signature =
    signed.proof.key_signature === undefined ? undefined : fromHex(signed.proof.key_signature);
  if (
    signed.proof.type !== 'signature' ||
    key === undefined ||
    signature === undefined ||
    !jubjubDigestSignatureValid(key, decoded.digest, signature)
  ) {
    return { ok: false, error: 'invalid_proof' };
  }
  return { ok: true, request: decoded.request };
}
