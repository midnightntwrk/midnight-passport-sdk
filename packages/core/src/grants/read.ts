import { AccountStateError } from '../acc-call.js';
import { AccountMissingError } from '../coins/signed-call.js';
import { readAccountLedger, type AccountLedgerOf } from '../inbox/ledger.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';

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

export interface GrantReadInput {
  readonly module: { readonly ledger: AccountLedgerOf };
  readonly indexer: Pick<Indexer, 'callInputs'>;
  readonly address: ContractAddress;
}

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

/** `undefined` when the account has no record under `grantId`. */
export async function readGrant(
  input: GrantReadInput,
  grantId: Uint8Array,
  options: CallOptions = {},
): Promise<GrantRead | undefined> {
  const inputs = await input.indexer.callInputs(input.address, options);
  if (inputs === undefined) throw new AccountMissingError();
  const ledger = await readAccountLedger(inputs.state.bytes, input.module.ledger);
  if (!isGrantLedger(ledger)) throw new AccountStateError();
  if (!ledger.grants.member(grantId)) return undefined;
  const record = ledger.grants.lookup(grantId);
  const status = !record.active
    ? 'revoked'
    : record.epoch === ledger.device_epoch && record.gen === ledger.grant_generation
      ? 'live'
      : 'stale';
  return { record, status };
}

/**
 * `at` is a block time in seconds. The node checks expiry against its own block time at
 * admission, which runs ahead of the wall clock, so a caller near the edge adds a margin.
 */
export function grantActiveAt(read: GrantRead, at: bigint): boolean {
  const { expires_at } = read.record.scope;
  return read.status === 'live' && (expires_at === 0n || at < expires_at);
}
