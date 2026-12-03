import {
  TimeoutError,
  grantCommitments,
  grantOriginHash,
  grantScopeArguments,
  isProfileOrigin,
  toHex,
  type CallInputs,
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
  grantActiveAt,
  listGrants,
  readGrant,
  requireDeployed,
  type AccountLedgerOf,
  type BuiltOwnerCall,
  type GrantRecord,
  type OwnerCall,
} from '@midnight-ntwrk/mn-passport-core/chain';
import type { GrantScope } from '@midnight-ntwrk/mn-passport-protocol';
import { ascii, fromAscii, fromHex } from './bytes.js';
import { contractPoint } from '@midnight-ntwrk/mn-passport-core';

/** 64 bytes, `x` then `y`, big-endian. A p256 grantee's RP and origin are its passkey's. */
export type GranteeKey =
  | { readonly scheme: 'p256'; readonly publicKey: Uint8Array; readonly rpIdHash: Uint8Array }
  | { readonly scheme: 'jubjub'; readonly publicKey: Uint8Array };

export interface GrantIssue {
  /** The normalized origin or client id. A grant replaces the earlier grant of this origin. */
  readonly origin: string;
  readonly grantee: GranteeKey;
  /** Without `read`: the viewing-key handoff is not built, and a shielded withdraw needs it. */
  readonly scope: GrantScope;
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
  };
}

export interface GrantsInput {
  readonly module: AccGrantModule;
  readonly address: ContractAddress;
  /** Holds which grant each origin has. */
  readonly local: LocalStore;
  readonly indexer: Pick<Indexer, 'callInputs' | 'latestBlockTime'>;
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
  readonly maxCoinValue: bigint;
  readonly record: GrantRecord;
  /** The grants of this origin that the call revoked first. */
  readonly revoked: readonly Uint8Array[];
  readonly status: TransactionStatus;
}

const HEX64 = /^[0-9a-f]{64}$/;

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

export type GrantReplaceInput = Pick<GrantsInput, 'module' | 'address' | 'local' | 'indexer'>;

function grantIdOf(
  { module, address }: Pick<GrantsInput, 'module' | 'address'>,
  { origin, grantee }: Pick<GrantIssue, 'origin' | 'grantee'>,
): Uint8Array {
  const self = { bytes: fromHex(address) };
  const point = contractPoint(grantee.publicKey);
  const originHash = grantOriginHash(origin);
  return grantee.scheme === 'p256'
    ? module.pureCircuits.derive_grant_id_with_p256(self, point, originHash, 0n)
    : module.pureCircuits.derive_grant_id_with_jubjub(
        self,
        { x: point.x, y: point.y },
        originHash,
        0n,
      );
}

async function replaced(
  input: GrantReplaceInput,
  origin: string,
  grantId: Uint8Array,
  options: CallOptions,
  state?: CallInputs['state'],
  headTime?: number,
): Promise<{ readonly index: Record<string, string>; readonly live: readonly Uint8Array[] }> {
  const { module, address } = input;
  const index = await loadIndex(input.local, address);
  // The chain holds no origin, so a live id that the index lacks may belong to this origin.
  const requested = toHex(grantId);
  const known = new Set([...Object.values(index), requested]);
  const listed = await listGrants(state === undefined ? input : { module, state }, options);
  // Expiry ends spending, but an active record still occupies its exact ID on chain.
  const current = listed.filter((g) => g.status === 'live');
  const at = current.some((g) => g.record.scope.expires_at !== 0n)
    ? (headTime ?? (await input.indexer.latestBlockTime(options)))
    : undefined;
  const seconds = at === undefined ? undefined : BigInt(Math.floor(at / 1000));
  const active = current.filter(
    (g) => seconds === undefined || grantActiveAt(g, seconds) || toHex(g.grantId) === requested,
  );
  if (active.some((g) => !known.has(toHex(g.grantId)))) {
    throw new RangeError(
      'A live grant is not in the local index. Revoke it, or revoke all grants.',
    );
  }
  const ids = new Set([index[origin], requested]);
  const live = active.filter((g) => ids.has(toHex(g.grantId)));
  return { index, live: live.map((g) => g.grantId) };
}

/**
 * The live grants that `issueGrant` revokes first for `request`, so a consent screen can name
 * them. Throws the same `RangeError` as `issueGrant` when a live grant is not in the local index.
 */
export async function grantsToReplace(
  input: GrantReplaceInput,
  request: Pick<GrantIssue, 'origin' | 'grantee'>,
  options: CallOptions = {},
): Promise<readonly Uint8Array[]> {
  return (await replaced(input, request.origin, grantIdOf(input, request), options)).live;
}

/**
 * Issues a withdraw grant, signed by the owner key, and waits until the indexer shows it. A live
 * grant of the same origin, or under the same id, is revoked first, with its own prompt. So a
 * replacement prompts twice, and a failed issue leaves the origin with no grant. Throws
 * `RangeError` before any prompt when a live grant of the account is not in the local index, and
 * `CircuitNotDeployedError` when the account cannot run a JubJub grantee's spend. Add the
 * grant-spend set, then issue again.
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
  const { grantee, scope } = request;
  if (scope.read) throw new RangeError('The owner does not issue a grant that reads yet.');
  if (grantee.publicKey.length !== 64) throw new RangeError('publicKey must be 64 bytes.');
  const rpIdHash = grantee.scheme === 'p256' ? grantee.rpIdHash : new Uint8Array(32);
  // The p256 grant spend rebuilds the origin from the grantee's signed client data.
  if (grantee.scheme === 'p256' && !isProfileOrigin(request.origin, input.originLength)) {
    throw new RangeError(`A p256 grantee's origin must be ${String(input.originLength)} bytes.`);
  }
  const binding = { rpIdHash, readPkHash: new Uint8Array(32) };
  // The signature comes before the circuit runs, so a contract refusal would cost a tap.
  const scopeArguments = grantScopeArguments(scope, binding);
  const { expiresAt } = scope.bounds;
  // The contract issues an expired grant, and a replacement revokes the live one first.
  const headTime = expiresAt === null ? undefined : await input.indexer.latestBlockTime(options);
  if (expiresAt !== null && expiresAt * 1000 <= (headTime ?? 0)) {
    throw new RangeError('The grant is already expired at the chain head.');
  }
  const originHash = grantOriginHash(request.origin);
  const grantId = grantIdOf(input, request);
  const salt = input.randomBytes(32);
  const { scopeDigest } = grantCommitments(salt, scope, binding);

  const read = (id: Uint8Array) =>
    readGrant({ module, indexer: input.indexer, address }, id, options);
  const waitFor = async (id: Uint8Array, live: boolean) => {
    const deadline = Date.now() + input.timeoutMs;
    for (;;) {
      const grant = await read(id);
      if ((grant?.status === 'live') === live) return grant;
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

  let state: CallInputs['state'] | undefined;
  if (grantee.scheme === 'jubjub') {
    const inputs = await input.indexer.callInputs(address, options);
    if (inputs === undefined) throw new AccountMissingError();
    state = inputs.state;
    // An account born before the grant-spend set takes the grant, then refuses every spend.
    await requireDeployed(
      state.bytes,
      scope.operations.map((operation) => `${operation}_with_grant_jubjub`),
      'jubjub',
    );
  }
  const { index, live } = await replaced(input, request.origin, grantId, options, state, headTime);
  const revoked: Uint8Array[] = [];
  for (const id of live) {
    await run({ circuit: 'revoke_grant', grantId: id });
    // The issue must sign the `auth_nonce` that the revoke left.
    await waitFor(id, false);
    revoked.push(id);
  }
  // Before the issue goes out, so a stop after it still finds this grant next time.
  const next = { ...index, [request.origin]: toHex(grantId) };
  await input.local.set(indexKey(address), ascii(JSON.stringify(next)));
  const status = await run({
    circuit: 'issue_grant',
    grantId,
    scopeDigest,
    scope: scopeArguments,
    salt,
  });
  const issued = await waitFor(grantId, true);
  if (issued === undefined) throw new AccountStateError();
  return {
    grantId,
    originHash,
    slot: 0,
    salt,
    maxCoinValue: scope.bounds.maxCoinValue,
    record: issued.record,
    revoked,
    status,
  };
}
