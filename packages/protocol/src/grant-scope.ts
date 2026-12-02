import { hasMembers, isHex32, isMembers, isUint } from './members.js';

// The scope that the pinned account can check: withdraw and read. A circuit scope needs a later
// pin, a new operation here, and a row in FEATURES.

export type GrantOperation =
  'withdraw_unshielded' | 'withdraw_shielded' | 'withdraw_shielded_to_contract';

/** `value` is 64 lowercase hex. */
export interface GrantRecipient {
  readonly kind: 'user' | 'zswap' | 'contract';
  readonly value: string;
}

/** Hex is 64 lowercase digits with no `0x`. */
export interface GrantBounds {
  /** All zero is NIGHT. */
  readonly color: string;
  readonly perCallCap: bigint;
  /** For the life of the grant. */
  readonly cap: bigint;
  /** A shielded withdraw refuses a coin above this value. */
  readonly maxCoinValue: bigint;
  /** Block time in UNIX seconds, checked at spend only. `null`: never. */
  readonly expiresAt: number | null;
  /** `null`: any recipient. */
  readonly recipient: GrantRecipient | null;
  /** The one contract that must make the call, so a direct call is refused. `null`: any caller. */
  readonly caller: string | null;
}

/** A read-only grant has no bounds: the account stores no cap, recipient, or caller for it. */
export type GrantScope =
  | {
      readonly operations: readonly [GrantOperation, ...GrantOperation[]];
      /** A shielded withdraw needs it. */
      readonly read: boolean;
      readonly bounds: GrantBounds;
    }
  | { readonly operations: readonly []; readonly read: true; readonly bounds?: undefined };

export interface RequestedGrant {
  /** 0 to 255, distinct in one request. */
  readonly slot: number;
  readonly scope: GrantScope;
}

/** The wire form of a `RequestedGrant`. Amounts are decimal strings and `expires_at` 0 is never. */
export interface RequestedGrantJson {
  readonly slot: number;
  readonly scope: readonly string[];
  readonly bounds?: {
    readonly color: string;
    readonly per_call_cap: string;
    readonly cap: string;
    readonly max_coin_value: string;
    readonly expires_at: number;
    readonly recipient: GrantRecipient | null;
    readonly caller?: string;
  };
}

/** The issue rule that a scope breaks. `out_of_range` is a width, a hex form, or an expiry of 0. */
export type GrantScopeRule =
  | 'duplicate_operation'
  | 'shielded_without_read'
  | 'per_call_above_cap'
  | 'zero_cap'
  | 'coin_bound_below_per_call'
  | 'recipient_not_honored'
  | 'out_of_range';

export type GrantScopeCheck =
  { readonly ok: true } | { readonly ok: false; readonly rule: GrantScopeRule };

const READ = 'midnight:account:read';
const FEATURES: Readonly<Record<GrantOperation, string>> = {
  withdraw_unshielded: 'midnight:account:withdraw_unshielded',
  withdraw_shielded: 'midnight:account:withdraw_shielded',
  withdraw_shielded_to_contract: 'midnight:account:withdraw_shielded_to_contract',
};
const OPERATIONS: readonly GrantOperation[] = [
  'withdraw_unshielded',
  'withdraw_shielded',
  'withdraw_shielded_to_contract',
];
const OPERATION_OF: ReadonlyMap<unknown, GrantOperation> = new Map(
  OPERATIONS.map((operation) => [FEATURES[operation], operation]),
);
// A pinned recipient admits only the withdraw that sends to its kind.
const HONORED_BY: Readonly<Record<GrantRecipient['kind'], GrantOperation>> = {
  user: 'withdraw_unshielded',
  zswap: 'withdraw_shielded',
  contract: 'withdraw_shielded_to_contract',
};
const KINDS: ReadonlySet<unknown> = new Set(Object.keys(HONORED_BY));
const U128 = 1n << 128n;
const UINT128 = /^(?:0|[1-9][0-9]{0,38})$/;

const isU128 = (value: bigint) => value >= 0n && value < U128;
const isAmount = (value: unknown): value is string =>
  typeof value === 'string' && UINT128.test(value) && BigInt(value) < U128;

/**
 * Every issue rule of the pinned account, and the recipient rule of the MIP. The owner signs
 * before the circuit runs, so a scope must pass this first.
 */
export function checkGrantScope(scope: GrantScope): GrantScopeCheck {
  const fail = (rule: GrantScopeRule) => ({ ok: false, rule }) as const;
  const { operations, read, bounds } = scope;
  if (new Set(operations).size !== operations.length) return fail('duplicate_operation');
  if (bounds === undefined) return { ok: true };
  const { color, perCallCap, cap, maxCoinValue, expiresAt, recipient, caller } = bounds;
  if (
    !isHex32(color) ||
    !isU128(perCallCap) ||
    !isU128(cap) ||
    !isU128(maxCoinValue) ||
    (expiresAt !== null && (!isUint(expiresAt) || expiresAt === 0)) ||
    (recipient !== null && !isHex32(recipient.value)) ||
    (caller !== null && !isHex32(caller))
  ) {
    return fail('out_of_range');
  }
  if (!read && operations.some((operation) => operation !== 'withdraw_unshielded')) {
    return fail('shielded_without_read');
  }
  if (perCallCap > cap) return fail('per_call_above_cap');
  if (cap === 0n) return fail('zero_cap');
  if (maxCoinValue < perCallCap) return fail('coin_bound_below_per_call');
  // The spend refuses every other withdraw under a pin, so the owner would approve a dead one.
  if (recipient !== null && operations.some((op) => op !== HONORED_BY[recipient.kind])) {
    return fail('recipient_not_honored');
  }
  return { ok: true };
}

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
  return {
    color,
    perCallCap: BigInt(per_call_cap),
    cap: BigInt(cap),
    maxCoinValue: BigInt(max_coin_value),
    expiresAt: expires_at === 0 ? null : expires_at,
    recipient,
    caller: caller ?? null,
  };
}

function readScope(item: Readonly<Record<string, unknown>>, names: readonly string[]) {
  if (!names.every((name) => name === READ || OPERATION_OF.has(name))) return 'invalid_scope';
  if (new Set(names).size !== names.length) return 'invalid_scope';
  const operations = names.flatMap((name) => OPERATION_OF.get(name) ?? []);
  // A shielded withdraw implies read, and the account needs the flag set.
  const read = names.includes(READ) || operations.some((op) => op !== 'withdraw_unshielded');
  const [first, ...rest] = operations;
  if ((first === undefined) === 'bounds' in item) return 'invalid_scope';
  if (first === undefined) return { operations: [], read: true } as const;
  const bounds = readBounds(item.bounds);
  if (bounds === undefined) return 'invalid_request';
  const scope = { operations: [first, ...rest], read, bounds } as const;
  return checkGrantScope(scope).ok ? scope : 'invalid_scope';
}

/** Reads the `grants` member of a request, or a roster entry made by `requestedGrantsJson`. */
export function readRequestedGrants(
  value: unknown,
): readonly RequestedGrant[] | 'invalid_request' | 'invalid_scope' {
  if (!Array.isArray(value) || value.length === 0) return 'invalid_request';
  const grants: RequestedGrant[] = [];
  for (const item of value as readonly unknown[]) {
    if (!isMembers(item) || !hasMembers(item, ['slot', 'scope', 'bounds'], ['slot', 'scope'])) {
      return 'invalid_request';
    }
    const { slot, scope: names } = item;
    if (!isUint(slot) || slot > 255 || !Array.isArray(names) || names.length === 0) {
      return 'invalid_request';
    }
    if (!names.every((name) => typeof name === 'string')) return 'invalid_request';
    if (grants.some((grant) => grant.slot === slot)) return 'invalid_scope';
    const scope = readScope(item, names);
    if (typeof scope === 'string') return scope;
    grants.push({ slot, scope });
  }
  return grants;
}

/** The wire form. It is also the form in which the owner keeps an approved scope. */
export function requestedGrantsJson(grants: readonly RequestedGrant[]): RequestedGrantJson[] {
  return grants.map(({ slot, scope }) => {
    const names = [...(scope.read ? [READ] : []), ...scope.operations.map((op) => FEATURES[op])];
    if (scope.bounds === undefined) return { slot, scope: names };
    const { color, perCallCap, cap, maxCoinValue, expiresAt, recipient, caller } = scope.bounds;
    const bounds = {
      color,
      per_call_cap: perCallCap.toString(),
      cap: cap.toString(),
      max_coin_value: maxCoinValue.toString(),
      expires_at: expiresAt ?? 0,
      recipient,
    };
    return { slot, scope: names, bounds: caller === null ? bounds : { ...bounds, caller } };
  });
}
