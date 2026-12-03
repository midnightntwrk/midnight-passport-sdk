export interface ProtocolVersion {
  readonly major: number;
  readonly minor: number;
}

export const PROTOCOL_VERSION: ProtocolVersion = Object.freeze({ major: 2, minor: 0 });

export type ProtocolVersionCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'higher-major' | 'lower-major' | 'higher-minor' };

/** Accept the current version and earlier minors of the same major. */
export function checkProtocolVersion(
  peer: ProtocolVersion,
  ours: ProtocolVersion = PROTOCOL_VERSION,
): ProtocolVersionCheck {
  if (peer.major !== ours.major) {
    return { ok: false, reason: peer.major > ours.major ? 'higher-major' : 'lower-major' };
  }
  return peer.minor <= ours.minor ? { ok: true } : { ok: false, reason: 'higher-minor' };
}
