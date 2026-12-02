import {
  DOMAIN_TAGS,
  checkGrantScope,
  type GrantOperation,
  type GrantRecipient,
  type GrantScope,
} from '@midnight-ntwrk/mn-passport-protocol';
import { ascii } from '../bytes.js';
import { fromHex } from '../hex.js';
import { bytes, hash, uint } from '../keys/challenge.js';

/** The arguments of `issue_grant` between `grant_id` and `scope_salt`, in the contract's order. */
export type GrantScopeArguments = readonly [
  opWithdrawUnshielded: boolean,
  opWithdrawShielded: boolean,
  opWithdrawShieldedToContract: boolean,
  read: boolean,
  color: Uint8Array,
  recipientKind: bigint,
  recipient: Uint8Array,
  maxCoinValue: bigint,
  perCallCap: bigint,
  cap: bigint,
  expiresAt: bigint,
  rpIdHash: Uint8Array,
  readPkHash: Uint8Array,
  windowLength: bigint,
  windowCap: bigint,
  caller: { readonly is_some: boolean; readonly value: { readonly bytes: Uint8Array } },
];

/** The scope inputs that come from the grantee key, not from the scope. 32 bytes each. */
export interface GranteeBinding {
  /** SHA-256 of the RP host for a p256 grantee, else zero. */
  readonly rpIdHash: Uint8Array;
  /** SHA-256 of the grantee's `read_pk` when the scope reads, else zero. */
  readonly readPkHash: Uint8Array;
}

/** The values that the account stores at issue, and the digest that the owner signs. */
export interface GrantCommitments {
  readonly objectCommit: Uint8Array;
  readonly rpCommit: Uint8Array;
  /** All zero when the scope has no caller. */
  readonly callerCommit: Uint8Array;
  /** The opening of a spent total of 0. */
  readonly spentCommit: Uint8Array;
  readonly scopeDigest: Uint8Array;
}

const KIND: Readonly<Record<GrantRecipient['kind'], bigint>> = {
  user: 1n,
  zswap: 2n,
  contract: 3n,
};
const zero = () => new Uint8Array(32);
// Only after checkGrantScope, which proves each hex value.
const hex32 = (value: string): Uint8Array => fromHex(value) ?? zero();
const flag = (value: boolean) => Uint8Array.of(value ? 1 : 0);

function tag(name: string): Uint8Array {
  const out = new Uint8Array(32);
  out.set(ascii(name));
  return out;
}

/** Throws `RangeError` when the scope breaks an issue rule, or when `read` has no `readPkHash`. */
export function grantScopeArguments(
  scope: GrantScope,
  binding: GranteeBinding,
): GrantScopeArguments {
  const check = checkGrantScope(scope);
  if (!check.ok) throw new RangeError(`The grant scope breaks the rule ${check.rule}.`);
  const rpIdHash = bytes(binding.rpIdHash, 32, 'rpIdHash');
  const readPkHash = bytes(binding.readPkHash, 32, 'readPkHash');
  if (scope.read && readPkHash.every((byte) => byte === 0)) {
    throw new RangeError('A grant that reads needs readPkHash.');
  }
  const operations: readonly GrantOperation[] = scope.operations;
  const { bounds } = scope;
  const recipient = bounds?.recipient ?? null;
  return [
    operations.includes('withdraw_unshielded'),
    operations.includes('withdraw_shielded'),
    operations.includes('withdraw_shielded_to_contract'),
    scope.read,
    bounds === undefined ? zero() : hex32(bounds.color),
    recipient === null ? 0n : KIND[recipient.kind],
    recipient === null ? zero() : hex32(recipient.value),
    bounds?.maxCoinValue ?? 0n,
    bounds?.perCallCap ?? 0n,
    bounds?.cap ?? 0n,
    BigInt(bounds?.expiresAt ?? 0),
    rpIdHash,
    readPkHash,
    0n,
    0n,
    bounds === undefined || bounds.caller === null
      ? { is_some: false, value: { bytes: zero() } }
      : { is_some: true, value: { bytes: hex32(bounds.caller) } },
  ];
}

export function grantSpentCommit(salt: Uint8Array, spent: bigint): Uint8Array {
  return hash([tag(DOMAIN_TAGS.grantSpent), bytes(salt, 32, 'salt'), uint(spent, 128, 'spent')]);
}

export function grantObjectCommit(salt: Uint8Array, scope: GrantScopeArguments): Uint8Array {
  const [, , , , color, kind, recipient, max] = scope;
  return hash([
    tag(DOMAIN_TAGS.grantObject),
    bytes(salt, 32, 'salt'),
    bytes(color, 32, 'color'),
    uint(kind, 8, 'recipientKind'),
    bytes(recipient, 32, 'recipient'),
    uint(max, 128, 'maxCoinValue'),
  ]);
}

/** `caller` is the 32 address bytes. A scope with no caller stores all zero instead. */
export function grantCallerCommit(salt: Uint8Array, caller: Uint8Array): Uint8Array {
  return hash([tag(DOMAIN_TAGS.grantCaller), bytes(salt, 32, 'salt'), bytes(caller, 32, 'caller')]);
}

/** Throws as `grantScopeArguments` does. */
export function grantCommitments(
  salt: Uint8Array,
  scope: GrantScope,
  binding: GranteeBinding,
): GrantCommitments {
  const s = bytes(salt, 32, 'salt');
  const args = grantScopeArguments(scope, binding);
  const [
    u,
    sh,
    shc,
    read,
    color,
    kind,
    recipient,
    max,
    perCall,
    cap,
    expires,
    rp,
    readPk,
    wl,
    wc,
    caller,
  ] = args;
  const k = uint(kind, 8, 'recipientKind');
  const m = uint(max, 128, 'maxCoinValue');
  const callerCommit = caller.is_some ? grantCallerCommit(s, caller.value.bytes) : zero();
  return {
    objectCommit: grantObjectCommit(s, args),
    rpCommit: hash([tag(DOMAIN_TAGS.grantRp), s, rp]),
    callerCommit,
    spentCommit: grantSpentCommit(s, 0n),
    scopeDigest: hash([
      tag(DOMAIN_TAGS.grantScope),
      s,
      flag(u),
      flag(sh),
      flag(shc),
      flag(read),
      color,
      k,
      recipient,
      m,
      uint(perCall, 128, 'perCallCap'),
      uint(cap, 128, 'cap'),
      uint(expires, 64, 'expiresAt'),
      rp,
      readPk,
      uint(wl, 64, 'windowLength'),
      uint(wc, 128, 'windowCap'),
      callerCommit,
    ]),
  };
}
