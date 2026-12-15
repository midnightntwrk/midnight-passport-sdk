import type { GrantOperation } from '@midnight-ntwrk/mn-passport-protocol';
import { AccountStateError } from '../acc-call.js';
import { sameBytes } from '../bytes.js';
import { AccountMissingError } from '../coins/signed-call.js';
import { fromHex } from '../hex.js';
import { readAccountLedger, type AccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { ContractState, Indexer } from '../seams/indexer.js';
import {
  grantCallerCommit,
  grantObjectCommit,
  grantSpentCommit,
  type GrantScopeArguments,
} from './scope.js';

/** The record as the account stores it. Color, recipient, spent total, RP and caller are commitments. */
export interface GrantRecord {
  readonly epoch: bigint;
  readonly gen: bigint;
  /** The `auth_nonce` of the issue. */
  readonly issued_at: bigint;
  readonly nonce: bigint;
  readonly spent_commit: Uint8Array;
  readonly window_start: bigint;
  readonly window_spent: bigint;
  readonly active: boolean;
  readonly scope: {
    readonly op_withdraw_unshielded: boolean;
    readonly op_withdraw_shielded: boolean;
    readonly op_withdraw_shielded_to_contract: boolean;
    readonly read: boolean;
    readonly object_commit: Uint8Array;
    readonly per_call_cap: bigint;
    readonly cap: bigint;
    /** Block time in seconds. 0: never. */
    readonly expires_at: bigint;
    readonly rp_commit: Uint8Array;
    readonly read_pk_hash: Uint8Array;
    readonly window_len: bigint;
    readonly window_cap: bigint;
    /** All zero when any caller may spend. */
    readonly caller_commit: Uint8Array;
  };
}

/** `stale`: a revoke of all grants, or a recovery, ended it. */
export type GrantStatus = 'live' | 'revoked' | 'stale';

export interface GrantRead {
  readonly record: GrantRecord;
  /** Expiry is not part of it: see `grantActiveAt`. */
  readonly status: GrantStatus;
}

/** One entry of `grants`, under its id. */
export interface ListedGrant extends GrantRead {
  readonly grantId: Uint8Array;
}

export interface GrantReadInput {
  readonly module: { readonly ledger: AccountLedgerOf };
  readonly indexer: Pick<Indexer, 'callInputs'>;
  readonly address: ContractAddress;
}

type GrantListInput =
  GrantReadInput | { readonly module: GrantReadInput['module']; readonly state: ContractState };

interface GrantLedger {
  readonly device_epoch: bigint;
  readonly grant_generation: bigint;
  readonly grants: { member(id: Uint8Array): boolean; lookup(id: Uint8Array): GrantRecord };
}

const isGrantLedger = (value: object): value is GrantLedger => {
  const { device_epoch, grant_generation, grants } = value as Record<string, unknown>;
  return (
    typeof device_epoch === 'bigint' &&
    typeof grant_generation === 'bigint' &&
    typeof grants === 'object' &&
    grants !== null &&
    typeof (grants as Record<string, unknown>).lookup === 'function'
  );
};

const isIterable = (
  grants: GrantLedger['grants'],
): grants is GrantLedger['grants'] & Iterable<[Uint8Array, GrantRecord]> =>
  Symbol.iterator in grants;

async function accountLedger(input: GrantReadInput, options: CallOptions): Promise<AccountLedger> {
  const inputs = await input.indexer.callInputs(input.address, options);
  if (inputs === undefined) throw new AccountMissingError();
  return readAccountLedger(inputs.state.bytes, input.module.ledger);
}

const statusOf = (ledger: GrantLedger, record: GrantRecord): GrantStatus =>
  !record.active
    ? 'revoked'
    : record.epoch === ledger.device_epoch && record.gen === ledger.grant_generation
      ? 'live'
      : 'stale';

/** `undefined` when the account has no record under `grantId`. */
export async function readGrant(
  input: GrantReadInput,
  grantId: Uint8Array,
  options: CallOptions = {},
): Promise<GrantRead | undefined> {
  return grantFromLedger(await accountLedger(input, options), grantId);
}

export function grantFromLedger(ledger: AccountLedger, grantId: Uint8Array): GrantRead | undefined {
  if (!isGrantLedger(ledger)) throw new AccountStateError();
  if (!ledger.grants.member(grantId)) return undefined;
  const record = ledger.grants.lookup(grantId);
  return { record, status: statusOf(ledger, record) };
}

/**
 * Every record in `grants`, in the map's order. A revoke of all grants empties the map, and a new
 * issue under an id replaces its record, so the list starts at the last revoke of all.
 * Pass the account state directly to list grants at the same block as another check.
 */
export async function listGrants(
  input: GrantListInput,
  options: CallOptions = {},
): Promise<readonly ListedGrant[]> {
  const ledger =
    'state' in input
      ? await readAccountLedger(input.state.bytes, input.module.ledger)
      : await accountLedger(input, options);
  if (!isGrantLedger(ledger) || !isIterable(ledger.grants)) throw new AccountStateError();
  const { grants } = ledger;
  return [...grants].map(([grantId, record]) => ({
    grantId,
    record,
    status: statusOf(ledger, record),
  }));
}

/**
 * `at` is a block time in seconds. The node checks expiry against its own block time at
 * admission, which runs ahead of the wall clock, so a caller near the edge adds a margin.
 */
export function grantActiveAt(read: GrantRead, at: bigint): boolean {
  const { expires_at } = read.record.scope;
  return read.status === 'live' && (expires_at === 0n || at < expires_at);
}

/** What the grantee holds and the record only commits to. */
export interface GrantOpening {
  readonly salt: Uint8Array;
  /** The scope the owner issued, as `issue_grant` took it. */
  readonly scope: GrantScopeArguments;
  /** The total spent under the grant so far. */
  readonly spent: bigint;
}

/** A shielded withdraw also gives the value of the coin it spends. */
export type GrantSpend = {
  readonly color: Uint8Array;
  readonly amount: bigint;
  /** The recipient's bytes. Its kind follows from the operation. */
  readonly recipient: Uint8Array;
  /** The contract that makes the call. Leave it out for a direct call. */
  readonly caller?: ContractAddress;
} & (
  | { readonly operation: 'withdraw_unshielded' }
  | {
      readonly operation: 'withdraw_shielded' | 'withdraw_shielded_to_contract';
      readonly coinValue: bigint;
    }
);

/** `opening`: the opening does not match the record, so no other answer holds. */
export type GrantRefusal =
  | 'opening'
  | 'operation'
  | 'caller'
  | 'color'
  | 'per-call-cap'
  | 'cap'
  | 'recipient'
  | 'coin-value';

const RECIPIENT_KIND: Readonly<Record<GrantOperation, bigint>> = {
  withdraw_unshielded: 1n,
  withdraw_shielded: 2n,
  withdraw_shielded_to_contract: 3n,
};

const opensObject = (record: GrantRecord, salt: Uint8Array, scope: GrantScopeArguments) =>
  sameBytes(grantObjectCommit(salt, scope), record.scope.object_commit);

const opensRecord = (record: GrantRecord, { salt, scope, spent }: GrantOpening): boolean =>
  opensObject(record, salt, scope) && sameBytes(grantSpentCommit(salt, spent), record.spent_commit);

/**
 * Whether the record was issued with this salt and the color, recipient, coin bound and caller of
 * `scope`. The spent total and the RP are not checked. Only a match of the grant id binds the
 * grantee key and the origin.
 */
export function opensGrant(
  record: GrantRecord,
  { salt, scope }: Pick<GrantOpening, 'salt' | 'scope'>,
): boolean {
  const { caller_commit } = record.scope;
  const caller = scope[15];
  const callerOpens = caller.is_some
    ? sameBytes(grantCallerCommit(salt, caller.value.bytes), caller_commit)
    : caller_commit.every((byte) => byte === 0);
  return callerOpens && opensObject(record, salt, scope);
}

/**
 * Runs the spend checks of the contract that the opening can answer. Liveness and expiry are not
 * among them: see `grantActiveAt`. The shielded change key is the spend builder's check.
 */
export function checkGrantSpend(
  record: GrantRecord,
  opening: GrantOpening,
  spend: GrantSpend,
): { readonly ok: true } | { readonly ok: false; readonly reason: GrantRefusal } {
  const refuse = (reason: GrantRefusal) => ({ ok: false, reason }) as const;
  // The circuit takes unsigned values, so a negative one would pass every cap below. A spend of
  // 0 moves nothing but still costs a fee.
  if (spend.amount <= 0n || ('coinValue' in spend && spend.coinValue < 0n)) {
    throw new RangeError('A spend amount must be above 0, and a coin value must not be negative.');
  }
  if (!opensRecord(record, opening)) return refuse('opening');
  const { scope } = record;
  const admitted = {
    withdraw_unshielded: scope.op_withdraw_unshielded,
    withdraw_shielded: scope.op_withdraw_shielded,
    withdraw_shielded_to_contract: scope.op_withdraw_shielded_to_contract,
  }[spend.operation];
  if (!admitted) return refuse('operation');
  if (scope.caller_commit.some((byte) => byte !== 0)) {
    const bytes = spend.caller === undefined ? undefined : fromHex(spend.caller);
    if (bytes?.length !== 32) return refuse('caller');
    if (!sameBytes(grantCallerCommit(opening.salt, bytes), scope.caller_commit)) {
      return refuse('caller');
    }
  }
  const [, , , , color, recipientKind, recipient, maxCoinValue] = opening.scope;
  if (!sameBytes(spend.color, color)) return refuse('color');
  if (spend.amount > scope.per_call_cap) return refuse('per-call-cap');
  if (opening.spent + spend.amount > scope.cap) return refuse('cap');
  const pinned =
    recipientKind === 0n ||
    (recipientKind === RECIPIENT_KIND[spend.operation] && sameBytes(recipient, spend.recipient));
  if (!pinned) return refuse('recipient');
  if (spend.operation !== 'withdraw_unshielded' && spend.coinValue > maxCoinValue) {
    return refuse('coin-value');
  }
  return { ok: true };
}

/** `undefined` when `spent` does not open the record's spent commitment. */
export function grantRemaining(
  record: GrantRecord,
  opening: Pick<GrantOpening, 'salt' | 'spent'>,
): { readonly perCall: bigint; readonly lifetime: bigint } | undefined {
  if (!sameBytes(grantSpentCommit(opening.salt, opening.spent), record.spent_commit)) {
    return undefined;
  }
  const lifetime = record.scope.cap - opening.spent;
  const { per_call_cap: perCall } = record.scope;
  return { perCall: perCall < lifetime ? perCall : lifetime, lifetime };
}
