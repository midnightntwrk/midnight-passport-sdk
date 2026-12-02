import { hasMembers, isHex32, isMembers, isUint } from './members.js';

// A placeholder until the shared scope type replaces this file. It holds what a grant on today's
// account pin can express: read and the three withdraws.

export type GrantOperation =
  | 'midnight:account:read'
  | 'midnight:account:withdraw_unshielded'
  | 'midnight:account:withdraw_shielded'
  | 'midnight:account:withdraw_shielded_to_contract';

export interface GrantRecipient {
  readonly kind: 'user' | 'zswap' | 'contract';
  /** 64 lowercase hex. */
  readonly value: string;
}

/** Amounts are decimal strings of a `Uint<128>`. Times are UNIX seconds, `0` for never. */
export interface GrantBounds {
  readonly color: string;
  readonly per_call_cap: string;
  readonly cap: string;
  readonly max_coin_value: string;
  readonly expires_at: number;
  readonly recipient: GrantRecipient | null;
  /** A contract address in 64 lowercase hex. Absent means any caller. */
  readonly caller?: string;
}

/** `bounds` is present exactly when `scope` holds a withdraw. */
export interface RequestedGrant {
  /** 0 to 255, distinct in one request. */
  readonly slot: number;
  readonly scope: readonly GrantOperation[];
  readonly bounds?: GrantBounds;
}

const OPERATIONS: ReadonlySet<unknown> = new Set<GrantOperation>([
  'midnight:account:read',
  'midnight:account:withdraw_unshielded',
  'midnight:account:withdraw_shielded',
  'midnight:account:withdraw_shielded_to_contract',
]);
const UINT128 = /^(?:0|[1-9][0-9]{0,38})$/;
const KINDS: ReadonlySet<unknown> = new Set(['user', 'zswap', 'contract']);

const isAmount = (value: unknown): value is string =>
  typeof value === 'string' && UINT128.test(value) && BigInt(value) < 1n << 128n;

function readRecipient(value: unknown): GrantRecipient | null | undefined {
  if (value === null) return null;
  if (!isMembers(value) || !hasMembers(value, ['kind', 'value'])) return undefined;
  const { kind, value: key } = value;
  return KINDS.has(kind) && isHex32(key)
    ? { kind: kind as GrantRecipient['kind'], value: key }
    : undefined;
}

function readBounds(value: unknown): GrantBounds | undefined {
  const required = ['color', 'per_call_cap', 'cap', 'max_coin_value', 'expires_at', 'recipient'];
  if (!isMembers(value) || !hasMembers(value, [...required, 'caller'], required)) return undefined;
  const { color, per_call_cap, cap, max_coin_value, expires_at, caller } = value;
  const recipient = readRecipient(value.recipient);
  if (
    !isHex32(color) ||
    !isAmount(per_call_cap) ||
    !isAmount(cap) ||
    !isAmount(max_coin_value) ||
    !isUint(expires_at) ||
    recipient === undefined ||
    (caller !== undefined && !isHex32(caller))
  ) {
    return undefined;
  }
  const bounds = { color, per_call_cap, cap, max_coin_value, expires_at, recipient };
  return caller === undefined ? bounds : { ...bounds, caller };
}

/** The `grants` member of a request. */
export function readRequestedGrants(
  value: unknown,
): readonly RequestedGrant[] | 'invalid_request' | 'invalid_scope' {
  if (!Array.isArray(value) || value.length === 0) return 'invalid_request';
  const grants: RequestedGrant[] = [];
  for (const item of value as readonly unknown[]) {
    if (!isMembers(item) || !hasMembers(item, ['slot', 'scope', 'bounds'], ['slot', 'scope'])) {
      return 'invalid_request';
    }
    const { slot, scope } = item;
    if (!isUint(slot) || slot > 255 || !Array.isArray(scope) || scope.length === 0) {
      return 'invalid_request';
    }
    if (!scope.every((name) => typeof name === 'string')) return 'invalid_request';
    if (!scope.every((name) => OPERATIONS.has(name))) return 'invalid_scope';
    const operations = scope as readonly GrantOperation[];
    if (grants.some((grant) => grant.slot === slot)) return 'invalid_scope';
    const withdraws = operations.some((name) => name !== 'midnight:account:read');
    if (withdraws !== 'bounds' in item) return 'invalid_scope';
    if (!withdraws) {
      grants.push({ slot, scope: operations });
      continue;
    }
    const bounds = readBounds(item.bounds);
    if (bounds === undefined) return 'invalid_request';
    grants.push({ slot, scope: operations, bounds });
  }
  return grants;
}
