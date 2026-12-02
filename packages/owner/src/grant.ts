import {
  TimeoutError,
  grantOriginHash,
  isProfileOrigin,
  toHex,
  type CallOptions,
  type ContractAddress,
  type Indexer,
  type LocalStore,
  type PlatformLock,
  type Prover,
  type Sender,
  type TransactionStatus,
} from '@midnight-ntwrk/mn-passport-core';
import {
  AccountMissingError,
  AccountStateError,
  readAccountLedger,
  type AccountLedgerOf,
  type BuiltOwnerCall,
  type GrantScopeArguments,
  type OwnerCall,
} from '@midnight-ntwrk/mn-passport-core/chain';
import { ascii, fromAscii, fromHex } from './bytes.js';
import { contractPoint } from './deploy/birth.js';

/** A withdraw grant on one unshielded color. The shared scope type of #193 replaces it. */
export interface WithdrawGrantScope {
  readonly operation: 'withdraw_unshielded';
  readonly color: Uint8Array;
  readonly perCallCap: bigint;
  /** For the whole life of the grant. */
  readonly cap: bigint;
  /** A block time in seconds. Without it, the grant does not expire. */
  readonly expiresAt?: bigint;
  /** Only this contract can make the call, and a direct call is refused. */
  readonly caller?: ContractAddress;
  /** The one unshielded address that can get the coins. */
  readonly recipient?: Uint8Array;
}

/** 64 bytes, `x` then `y`, big-endian. A p256 grantee's RP and origin are its passkey's. */
export type GranteeKey =
  | { readonly scheme: 'p256'; readonly publicKey: Uint8Array; readonly rpIdHash: Uint8Array }
  | { readonly scheme: 'jubjub'; readonly publicKey: Uint8Array };

export interface GrantIssue {
  /** The normalized origin or client id. A grant replaces the earlier grant of this origin. */
  readonly origin: string;
  readonly grantee: GranteeKey;
  readonly scope: WithdrawGrantScope;
}

export interface GrantRecord {
  readonly epoch: bigint;
  readonly gen: bigint;
  /** The `auth_nonce` of the issue. */
  readonly issued_at: bigint;
  readonly nonce: bigint;
  readonly active: boolean;
  readonly scope: {
    readonly op_withdraw_unshielded: boolean;
    readonly object_commit: Uint8Array;
    readonly per_call_cap: bigint;
    readonly cap: bigint;
    readonly expires_at: bigint;
    readonly caller_commit: Uint8Array;
  };
}

/** The parts of the compiled ACC module that a grant runs. */
export interface AccGrantModule {
  readonly ledger: AccountLedgerOf;
  readonly pureCircuits: {
    derive_grant_id_with_p256(
      self: { readonly bytes: Uint8Array },
      pk: ReturnType<typeof contractPoint>,
      originHash: Uint8Array,
      slot: bigint,
    ): Uint8Array;
    derive_grant_id_with_jubjub(
      self: { readonly bytes: Uint8Array },
      pk: { readonly x: bigint; readonly y: bigint },
      originHash: Uint8Array,
      slot: bigint,
    ): Uint8Array;
    derive_grant_scope_digest(salt: Uint8Array, ...scope: GrantScopeArguments): Uint8Array;
  };
}

export interface GrantsInput {
  readonly module: AccGrantModule;
  readonly address: ContractAddress;
  /** Holds which grant each origin has. */
  readonly local: LocalStore;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  /** `buildOwnerCall` with the account's inputs and signer. Each build prompts once. */
  readonly build: (call: OwnerCall, options: CallOptions) => Promise<BuiltOwnerCall>;
  readonly prover: Pick<Prover, 'prove'>;
  readonly sender: Pick<Sender, 'send'>;
  /** The manifest's: a p256 grantee's origin must have this length. */
  readonly originLength: number;
  readonly randomBytes: (length: number) => Uint8Array;
  /** Bounds each send and each wait for the indexer. */
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  /** `Platform.lock`. Without it, two tabs that issue for one origin can both leave a live grant. */
  readonly lock?: PlatformLock;
}

export interface IssuedGrant {
  readonly grantId: Uint8Array;
  readonly originHash: Uint8Array;
  readonly slot: 0;
  /** The grantee needs it, and `scope`, to spend. */
  readonly salt: Uint8Array;
  /** Equal to the per-call cap. */
  readonly maxCoinValue: bigint;
  readonly record: GrantRecord;
  /** The grants of this origin that the call revoked first. */
  readonly revoked: readonly Uint8Array[];
  readonly status: TransactionStatus;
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
  module: Pick<AccGrantModule, 'ledger'>,
  stateBytes: Uint8Array,
  grantId: Uint8Array,
): Promise<{ readonly record: GrantRecord; readonly live: boolean } | undefined> {
  const ledger = await readAccountLedger(stateBytes, module.ledger);
  if (!isGrantLedger(ledger)) throw new AccountStateError();
  if (!ledger.grants.member(grantId)) return undefined;
  const record = ledger.grants.lookup(grantId);
  // The contract's own test. An expired grant stays live until a revoke.
  const live =
    record.active && record.epoch === ledger.device_epoch && record.gen === ledger.grant_generation;
  return { record, live };
}

const U64 = 1n << 64n;
const U128 = 1n << 128n;
const HEX64 = /^[0-9a-f]{64}$/;

// The signature comes before the circuit runs, so a contract refusal would cost a tap.
function scopeArguments(scope: WithdrawGrantScope, rpIdHash: Uint8Array): GrantScopeArguments {
  const { color, perCallCap, cap, expiresAt = 0n, caller, recipient } = scope;
  if (scope.operation !== 'withdraw_unshielded') throw new RangeError('Unknown grant operation.');
  if (color.length !== 32) throw new RangeError('color must be 32 bytes.');
  if (recipient !== undefined && recipient.length !== 32) {
    throw new RangeError('recipient must be 32 bytes.');
  }
  if (caller !== undefined && !HEX64.test(caller))
    throw new RangeError('caller is not an address.');
  if (cap <= 0n || cap >= U128) throw new RangeError('cap must be above 0 and below 2^128.');
  if (perCallCap < 0n || perCallCap > cap) {
    throw new RangeError('perCallCap must be from 0 to cap.');
  }
  if (expiresAt < 0n || expiresAt >= U64) throw new RangeError('expiresAt must fit 64 bits.');
  return [
    true,
    false,
    false,
    false,
    color,
    recipient === undefined ? 0n : 1n,
    recipient ?? new Uint8Array(32),
    perCallCap,
    perCallCap,
    cap,
    expiresAt,
    rpIdHash,
    new Uint8Array(32),
    0n,
    0n,
    caller === undefined
      ? { is_some: false, value: { bytes: new Uint8Array(32) } }
      : { is_some: true, value: { bytes: fromHex(caller) } },
  ];
}

const indexKey = (address: string) => `passport:grant-origins:v1:${address}`;

async function loadIndex(store: LocalStore, address: string): Promise<Record<string, string>> {
  const bytes = await store.get(indexKey(address));
  if (bytes === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(fromAscii(bytes));
  } catch {
    // Handled below with the other bad shapes.
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every((id) => typeof id === 'string' && HEX64.test(id))
  ) {
    return value as Record<string, string>;
  }
  // Without the index the old grant of an origin cannot be found, so nothing is issued.
  throw new RangeError('The grant index in the local store is not valid.');
}

/**
 * Issues a withdraw grant, signed by the owner key, and waits until the indexer shows it. A live
 * grant of the same origin, or under the same id, is revoked first, with its own prompt. So a
 * replacement prompts twice, and a failed issue leaves the origin with no grant.
 */
export async function issueGrant(
  input: GrantsInput,
  request: GrantIssue,
  options: CallOptions = {},
): Promise<IssuedGrant> {
  const lock = input.lock ?? (<A>(_name: string, fn: () => Promise<A>): Promise<A> => fn());
  // The index read, the revokes and the issue are one step, so a second tab sees this grant.
  return lock(`mn-passport:grant:${input.address}`, () => issueUnlocked(input, request, options));
}

async function issueUnlocked(
  input: GrantsInput,
  request: GrantIssue,
  options: CallOptions,
): Promise<IssuedGrant> {
  const { module, address } = input;
  const { grantee } = request;
  if (grantee.publicKey.length !== 64) throw new RangeError('publicKey must be 64 bytes.');
  const rpIdHash = grantee.scheme === 'p256' ? grantee.rpIdHash : new Uint8Array(32);
  if (rpIdHash.length !== 32) throw new RangeError('rpIdHash must be 32 bytes.');
  // The p256 grant spend rebuilds the origin from the grantee's signed client data.
  if (grantee.scheme === 'p256' && !isProfileOrigin(request.origin, input.originLength)) {
    throw new RangeError(`A p256 grantee's origin must be ${String(input.originLength)} bytes.`);
  }
  const scope = scopeArguments(request.scope, rpIdHash);
  const originHash = grantOriginHash(request.origin);
  const self = { bytes: fromHex(address) };
  const point = contractPoint(grantee.publicKey);
  const grantId =
    grantee.scheme === 'p256'
      ? module.pureCircuits.derive_grant_id_with_p256(self, point, originHash, 0n)
      : module.pureCircuits.derive_grant_id_with_jubjub(
          self,
          { x: point.x, y: point.y },
          originHash,
          0n,
        );
  const salt = input.randomBytes(32);
  const scopeDigest = module.pureCircuits.derive_grant_scope_digest(salt, ...scope);

  const read = async (id: Uint8Array) => {
    const inputs = await input.indexer.callInputs(address, options);
    if (inputs === undefined) throw new AccountMissingError();
    return readGrant(module, inputs.state.bytes, id);
  };
  const waitFor = async (id: Uint8Array, live: boolean) => {
    const deadline = Date.now() + input.timeoutMs;
    for (;;) {
      const grant = await read(id);
      if ((grant?.live ?? false) === live) return grant;
      if (Date.now() > deadline) throw new TimeoutError(input.timeoutMs);
      await input.sleep(1_000);
    }
  };
  const run = (call: OwnerCall) =>
    input.sender.send(
      async (o) => {
        const built = await input.build(call, o);
        return input.prover.prove(built.transaction, [built.circuit], o);
      },
      { account: address, until: 'final', timeoutMs: input.timeoutMs, ...options },
    );

  const index = await loadIndex(input.local, address);
  const earlier = index[request.origin];
  const ids = [...new Set([earlier, toHex(grantId)].filter((id) => id !== undefined))];
  const revoked: Uint8Array[] = [];
  for (const id of ids.map(fromHex)) {
    if (!(await read(id))?.live) continue;
    await run({ circuit: 'revoke_grant', grantId: id });
    // The issue must sign the `auth_nonce` that the revoke left.
    await waitFor(id, false);
    revoked.push(id);
  }
  // Before the issue goes out, so a stop after it still finds this grant next time.
  const next = { ...index, [request.origin]: toHex(grantId) };
  await input.local.set(indexKey(address), ascii(JSON.stringify(next)));
  const status = await run({ circuit: 'issue_grant', grantId, scopeDigest, scope, salt });
  const issued = await waitFor(grantId, true);
  if (issued === undefined) throw new AccountStateError();
  return {
    grantId,
    originHash,
    slot: 0,
    salt,
    maxCoinValue: request.scope.perCallCap,
    record: issued.record,
    revoked,
    status,
  };
}
