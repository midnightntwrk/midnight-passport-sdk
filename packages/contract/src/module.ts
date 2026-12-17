import type { AccArtifact } from './artifact.js';
import { pinnedKey } from './deployed.js';
import { AccountStateError, ArtifactIntegrityError } from './errors.js';
import { FrozenMap, isRecord } from './manifest.js';
import { toHex } from './sha256.js';

export const ACC_MODULE_FILE = 'contract/index.js';

export interface AccPoint {
  readonly x: bigint;
  readonly y: bigint;
}

export interface AccGrantScope {
  readonly withdrawUnshielded: boolean;
  readonly withdrawShielded: boolean;
  readonly withdrawShieldedToContract: boolean;
  readonly read: boolean;
  readonly objectCommit: Uint8Array;
  readonly perCallCap: bigint;
  readonly cap: bigint;
  readonly expiresAt: bigint;
  readonly rpCommit: Uint8Array;
  readonly readPkHash: Uint8Array;
  readonly windowLength: bigint;
  readonly windowCap: bigint;
  readonly callerCommit: Uint8Array;
}

export interface AccGrant {
  readonly epoch: bigint;
  readonly generation: bigint;
  readonly issuedAt: bigint;
  readonly nonce: bigint;
  readonly spentCommit: Uint8Array;
  readonly windowStart: bigint;
  readonly windowSpent: bigint;
  readonly active: boolean;
  readonly scope: AccGrantScope;
}

export interface AccRecovery {
  readonly publicKey: AccPoint;
  /** The used part of the public vector, in key order. */
  readonly phi: readonly bigint[];
  readonly session: Uint8Array;
  readonly wrap: Uint8Array;
  readonly version: bigint;
  readonly vetoWindow: bigint;
  /** `entry` is lowercase hex. */
  readonly pending:
    | { readonly entry: string; readonly publicKey: AccPoint; readonly notBefore: bigint }
    | undefined;
}

export interface AccountState {
  /** The value that the next signed challenge must cover. */
  readonly authNonce: bigint;
  /** Lowercase hex device entries. */
  readonly devices: readonly string[];
  readonly deviceEpoch: bigint;
  /** Keyed by the lowercase hex grant ID. */
  readonly grants: ReadonlyMap<string, AccGrant>;
  readonly grantGeneration: bigint;
  /** 0 is the legacy activation, 1 the signed bootstrap. */
  readonly bootstrapMode: 0 | 1;
  /** 32 zero bytes in mode 0. */
  readonly bootstrapNetwork: Uint8Array;
  readonly recovery: AccRecovery;
}

export interface AccModule {
  /** The `Contract` class, for the call builder. */
  readonly Contract: new (witnesses: never) => object;
  /** Rejects bytes that are not a serialized ACC state with `AccountStateError`. */
  decodeState(bytes: Uint8Array): Promise<AccountState>;
}

const fail = (): never => {
  throw new AccountStateError();
};
const int = (value: unknown): bigint => (typeof value === 'bigint' ? value : fail());
const flag = (value: unknown): boolean => (typeof value === 'boolean' ? value : fail());
const bytes = (value: unknown): Uint8Array =>
  value instanceof Uint8Array ? value.slice() : fail();
const id = (value: unknown): string => {
  const raw = bytes(value);
  return raw.length === 32 ? toHex(raw) : fail();
};
const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? Reflect.get(value, name) : fail();
const point = (value: unknown): AccPoint =>
  Object.freeze({ x: int(field(value, 'x')), y: int(field(value, 'y')) });

const isIterable = (value: unknown): value is Iterable<unknown> =>
  typeof value === 'object' && value !== null && Symbol.iterator in value;

const items = (value: unknown): unknown[] => (isIterable(value) ? [...value] : fail());

function pairs(value: unknown): [unknown, unknown][] {
  return items(value).map((item) =>
    Array.isArray(item) && item.length === 2 ? [item[0], item[1]] : fail(),
  );
}

function scopeOf(value: unknown): AccGrantScope {
  const get = (name: string): unknown => field(value, name);
  return Object.freeze({
    withdrawUnshielded: flag(get('op_withdraw_unshielded')),
    withdrawShielded: flag(get('op_withdraw_shielded')),
    withdrawShieldedToContract: flag(get('op_withdraw_shielded_to_contract')),
    read: flag(get('read')),
    objectCommit: bytes(get('object_commit')),
    perCallCap: int(get('per_call_cap')),
    cap: int(get('cap')),
    expiresAt: int(get('expires_at')),
    rpCommit: bytes(get('rp_commit')),
    readPkHash: bytes(get('read_pk_hash')),
    windowLength: int(get('window_len')),
    windowCap: int(get('window_cap')),
    callerCommit: bytes(get('caller_commit')),
  });
}

function grantOf(value: unknown): AccGrant {
  const get = (name: string): unknown => field(value, name);
  return Object.freeze({
    epoch: int(get('epoch')),
    generation: int(get('gen')),
    issuedAt: int(get('issued_at')),
    nonce: int(get('nonce')),
    spentCommit: bytes(get('spent_commit')),
    windowStart: int(get('window_start')),
    windowSpent: int(get('window_spent')),
    active: flag(get('active')),
    scope: scopeOf(get('scope')),
  });
}

function bootstrapOf(
  mode: unknown,
  network: unknown,
): Pick<AccountState, 'bootstrapMode' | 'bootstrapNetwork'> {
  const raw = bytes(network);
  const value = int(mode);
  return {
    bootstrapMode: value === 0n ? 0 : value === 1n ? 1 : fail(),
    bootstrapNetwork: raw.length === 32 ? raw : fail(),
  };
}

function accountState(view: unknown): AccountState {
  const get = (name: string): unknown => field(view, name);
  // The contract keys the vector from 1 and stores 4 values, of which `recovery_phi_len` count.
  const phi = new Map(pairs(get('recovery_phi')).map(([key, value]) => [int(key), int(value)]));
  const phiLength = Number(int(get('recovery_phi_len')));
  return Object.freeze({
    authNonce: int(get('auth_nonce')),
    devices: Object.freeze(items(get('devices')).map(id)),
    deviceEpoch: int(get('device_epoch')),
    grants: new FrozenMap(
      new Map(pairs(get('grants')).map(([key, value]) => [id(key), grantOf(value)])),
    ),
    grantGeneration: int(get('grant_generation')),
    ...bootstrapOf(get('bootstrap_mode'), get('bootstrap_network')),
    recovery: Object.freeze({
      publicKey: point(get('recovery_pk')),
      phi: Object.freeze(
        Array.from({ length: phiLength }, (_, i) => phi.get(BigInt(i + 1)) ?? fail()),
      ),
      session: bytes(get('recovery_session')),
      wrap: bytes(get('recovery_wrap')),
      version: int(get('recovery_version')),
      vetoWindow: int(get('veto_window')),
      pending: flag(get('pending_recovery'))
        ? Object.freeze({
            entry: id(get('pending_entry')),
            publicKey: point(get('pending_recovery_pk')),
            notBefore: int(get('pending_not_before')),
          })
        : undefined,
    }),
  });
}

/**
 * `load` imports the module, for example with `import()` of a bundled copy, or of the file
 * that `artifact.read(ACC_MODULE_FILE)` checked. Rejects with `ArtifactIntegrityError` a
 * module whose verifier key hashes are not those of the pinned build.
 */
export async function loadAccModule(
  artifact: AccArtifact,
  load: () => Promise<unknown>,
): Promise<AccModule> {
  const { Contract, ledger } = checkedModule(artifact, await load());

  return Object.freeze({
    Contract,
    async decodeState(stateBytes: Uint8Array): Promise<AccountState> {
      // Loaded here, so that a browser can load the runtimes first.
      const { ContractState } =
        await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');
      try {
        const view: unknown = Reflect.apply(ledger, undefined, [
          ContractState.deserialize(stateBytes).data,
        ]);
        return accountState(view);
      } catch (cause) {
        throw cause instanceof AccountStateError ? cause : new AccountStateError({ cause });
      }
    },
  });
}

/** The same build check for the decoded view and the generated module. */
export function checkedModule(
  artifact: AccArtifact,
  loaded: unknown,
): { Contract: new (witnesses: never) => object; ledger: (state: never) => unknown } {
  const refuse = (): never => {
    throw new ArtifactIntegrityError(ACC_MODULE_FILE, 'build');
  };
  if (!isRecord(loaded)) return refuse();
  const { Contract, ledger, expectedVk } = loaded;
  if (typeof Contract !== 'function' || typeof ledger !== 'function' || !isRecord(expectedVk)) {
    return refuse();
  }
  // A keyed build holds the SHA-256 of each verifier key. This ties a bundled module to the pin.
  const pinned = [...artifact.manifest.files.keys()].filter(
    (path) => path.startsWith('keys/') && path.endsWith('.verifier'),
  );
  const names = Object.keys(expectedVk);
  if (
    names.length !== pinned.length ||
    names.some((circuit) => expectedVk[circuit] !== pinnedKey(artifact.manifest, circuit))
  ) {
    return refuse();
  }
  return {
    Contract: Contract as new (witnesses: never) => object,
    ledger: ledger as (state: never) => unknown,
  };
}
