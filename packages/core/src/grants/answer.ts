import type { GrantScope, RequestedGrant } from '@midnight-ntwrk/mn-passport-protocol';
import { sameBytes } from '../bytes.js';
import { fromHex, toHex } from '../hex.js';
import type { AccountLedgerOf } from '../inbox/ledger.js';
import { grantOriginHash, littleEndian } from '../keys/challenge.js';
import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import { readGrant, type GrantRecord } from './read.js';
import { grantCommitments, grantScopeArguments } from './scope.js';
import type { HeldGrant } from './spend.js';

/** The compiled ACC module parts that the check of an answer runs. */
export interface GrantCheckModule {
  readonly ledger: AccountLedgerOf;
  readonly pureCircuits: {
    derive_grant_id_with_jubjub(
      self: { readonly bytes: Uint8Array },
      pk: { readonly x: bigint; readonly y: bigint },
      originHash: Uint8Array,
      slot: bigint,
    ): Uint8Array;
  };
}

/**
 * `state`: no request of this browser waits for the answer. `answer`: the issuer, chain,
 * account, or scope differs from the request. `not-indexed`: the chain has no record yet; try the
 * same answer again later. The other reasons are evidence against the authorizer: do not use
 * the key, and ask the user to revoke from another device.
 */
export type GrantAnswerRefusal =
  'malformed' | 'state' | 'answer' | 'grant-id' | 'not-indexed' | 'not-live' | 'opening';

export class GrantAnswerError extends PassportError {
  readonly _tag = 'GrantAnswerError';
  readonly code = 'GRANT_ANSWER_REFUSED';
  readonly reason: GrantAnswerRefusal;

  constructor(reason: GrantAnswerRefusal) {
    super(`The grant answer was refused (${reason}).`);
    this.name = 'GrantAnswerError';
    this.reason = reason;
  }
}

/** What the grantee asked for, from its own pending request. */
export interface AskedGrant {
  readonly chain: string;
  readonly account?: ContractAddress;
  /** The final `client_id`. It feeds the grant id. */
  readonly clientId: string;
  /** The grant key in the wire form: x and y, each 32 bytes little-endian. */
  readonly publicKey: Uint8Array;
  readonly scope: GrantScope;
}

/** A granted answer as a response reader gives it. Hints only, until checked. */
export interface GivenGrant {
  readonly chain: string;
  readonly account: string;
  readonly grant_id: string;
  readonly scope_salt: string;
  readonly grant: RequestedGrant;
}

export interface GrantAnswerCheckInput {
  readonly module: GrantCheckModule;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  readonly options?: CallOptions;
}

/** A grant that the chain shows live and that opens under the answer. */
export interface CheckedGrant extends HeldGrant {
  /** The approved scope, which can be narrower than the request. */
  readonly scope: GrantScope;
  readonly record: GrantRecord;
}

export type GrantAnswerCheck =
  | { readonly ok: true; readonly grant: CheckedGrant }
  | { readonly ok: false; readonly reason: Exclude<GrantAnswerRefusal, 'malformed' | 'state'> };

/** `returned` equals `asked` or narrows it. */
function narrows(asked: GrantScope, returned: GrantScope): boolean {
  if (returned.read && !asked.read) return false;
  if (!returned.operations.every((op) => (asked.operations as readonly string[]).includes(op))) {
    return false;
  }
  const a = asked.bounds;
  const r = returned.bounds;
  if (r === undefined) return true;
  if (a === undefined) return false;
  const pinned = <T>(want: T | null, got: T | null, same: (x: T, y: T) => boolean) =>
    want === null || (got !== null && same(want, got));
  return (
    r.color === a.color &&
    r.perCallCap <= a.perCallCap &&
    r.cap <= a.cap &&
    r.maxCoinValue <= a.maxCoinValue &&
    pinned(a.expiresAt, r.expiresAt, (x, y) => y <= x) &&
    pinned(a.recipient, r.recipient, (x, y) => x.kind === y.kind && x.value === y.value) &&
    // A caller pin must stay the same pin.
    pinned(a.caller, r.caller, (x, y) => x === y)
  );
}

/**
 * Checks a granted answer against the request and against the chain: the answer gives only the
 * salt and the scope, and the record must open under them. A failed chain read throws.
 */
export async function checkGrantAnswer(
  input: GrantAnswerCheckInput,
  asked: AskedGrant,
  given: GivenGrant,
): Promise<GrantAnswerCheck> {
  const { scope } = given.grant;
  if (
    given.chain !== asked.chain ||
    (asked.account !== undefined && given.account !== asked.account) ||
    given.grant.slot !== 0 ||
    !narrows(asked.scope, scope)
  ) {
    return { ok: false, reason: 'answer' };
  }
  const address = given.account;
  const pk = asked.publicKey;
  const originHash = grantOriginHash(asked.clientId);
  const grantId = input.module.pureCircuits.derive_grant_id_with_jubjub(
    { bytes: fromHex(address) ?? new Uint8Array(32) },
    { x: littleEndian(pk.subarray(0, 32)), y: littleEndian(pk.subarray(32)) },
    originHash,
    0n,
  );
  if (toHex(grantId) !== given.grant_id) return { ok: false, reason: 'grant-id' };
  const read = await readGrant(
    { module: input.module, indexer: input.indexer, address },
    grantId,
    input.options,
  );
  // The authorizer's indexer can be ahead of this one.
  if (read === undefined) return { ok: false, reason: 'not-indexed' };
  if (read.status !== 'live') return { ok: false, reason: 'not-live' };
  const salt = fromHex(given.scope_salt) ?? new Uint8Array(32);
  const zero = new Uint8Array(32);
  const binding = { rpIdHash: zero, readPkHash: zero };
  const commits = grantCommitments(salt, scope, binding);
  const args = grantScopeArguments(scope, binding);
  const { record } = read;
  const [unshielded, shielded, toContract, reads, , , , , perCall, cap, expires] = args;
  const r = record.scope;
  if (
    !sameBytes(commits.objectCommit, r.object_commit) ||
    !sameBytes(commits.rpCommit, r.rp_commit) ||
    !sameBytes(commits.callerCommit, r.caller_commit) ||
    !sameBytes(commits.spentCommit, record.spent_commit) ||
    unshielded !== r.op_withdraw_unshielded ||
    shielded !== r.op_withdraw_shielded ||
    toContract !== r.op_withdraw_shielded_to_contract ||
    reads !== r.read ||
    perCall !== r.per_call_cap ||
    cap !== r.cap ||
    expires !== r.expires_at
  ) {
    return { ok: false, reason: 'opening' };
  }
  return {
    ok: true,
    grant: {
      address,
      grantId,
      originHash,
      slot: 0,
      opening: { salt, scope: args, spent: 0n },
      scope,
      record,
    },
  };
}
