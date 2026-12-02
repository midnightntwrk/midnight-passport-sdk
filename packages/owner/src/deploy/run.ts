import {
  PassportError,
  TimeoutError,
  type CallInputs,
  type DeviceKeys,
  type Indexer,
  type LocalStore,
  type PlatformLock,
  type Prover,
  type Sender,
  type TransactionStatus,
} from '@midnight-ntwrk/mn-passport-core';
import { saveRecord } from '../account.js';
import { AuthorityKeyMismatchError, type AuthorityKey } from '../kernel/index.js';
import { deployTransaction, updateTransaction } from './birth.js';
import { ACTIVATION_CIRCUIT } from './plan.js';
import { dropStaleDeviceKey } from './signed-birth.js';
import type { Ledger } from './price.js';
import {
  holdsBootSecret,
  loadRecord,
  writeRecord,
  type AnyBirthRecord,
  type BirthRecord,
  type SignedBirthRecord,
} from './record.js';

const withoutBootSecret = (record: AnyBirthRecord): AnyBirthRecord =>
  record.version === 1
    ? { ...record, salt: undefined }
    : { ...record, temporary: { ...record.temporary, wrap: undefined }, approval: undefined };

export type DeployProgress =
  | { readonly kind: 'planned'; readonly waves: number }
  | {
      readonly kind: 'wave';
      readonly n: number;
      readonly of: number;
      readonly status: TransactionStatus;
    }
  | { readonly kind: 'skipped'; readonly n: number; readonly of: number }
  | { readonly kind: 'registered' }
  /** A proof of `circuit` started. The app picks its own time estimate. A rebuild starts again. */
  | { readonly kind: 'proving'; readonly circuit: string }
  | { readonly kind: 'proved'; readonly circuit: string }
  /** The proved call goes to the node. */
  | { readonly kind: 'submitted'; readonly circuit: string }
  /** The activation is final. */
  | { readonly kind: 'activated'; readonly status: TransactionStatus }
  | { readonly kind: 'done' };

export interface RunOptions {
  readonly ledger: Ledger;
  readonly store: LocalStore;
  readonly sender: Sender;
  readonly prover: Prover;
  /** Give it a `nodeUrl`, so that a wave shows before finality. */
  readonly indexer: Indexer;
  readonly authority: AuthorityKey;
  /** `true` once the account's initial device is active. The compiled module reads it. */
  readonly booted: (stateBytes: Uint8Array) => boolean;
  /**
   * Builds the unproven activation (see `signedActivationCall`). A booted account needs none. A
   * new approval goes to `keep` before the build, so the run stores it before the proof.
   */
  readonly activate?: (
    record: AnyBirthRecord,
    inputs: CallInputs,
    ttlSeconds: number,
    keep: (approved: SignedBirthRecord) => Promise<void>,
  ) => Promise<Uint8Array>;
  /**
   * Mode 1 only: registers the passkey once the account is on chain, and saves the record, as
   * `registerPasskey` does. It prompts, so the app can wait for a tap before it starts.
   */
  readonly register?: (record: SignedBirthRecord) => Promise<SignedBirthRecord>;
  /**
   * `Platform.lock`. Without it, two tabs on one record can each register a passkey, and only
   * one of them can activate.
   */
  readonly lock?: PlatformLock;
  /** Mode 1: deletes a device key that a stop after the registration left. */
  readonly deviceKeys?: DeviceKeys;
  readonly verifierKey: (circuit: string) => Promise<Uint8Array>;
  /** Bounds each wait on the chain. */
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly onProgress?: (progress: DeployProgress) => void;
}

/**
 * Sends what the chain lacks, in order: wave 1, the passkey of a mode 1 birth, activation, then
 * each update.
 * A stop at any point resumes from the record and the chain. A wave in flight
 * is never paid again before its TTL passes.
 */
export function runBirth(start: BirthRecord, options: RunOptions): Promise<BirthRecord>;
export function runBirth(start: SignedBirthRecord, options: RunOptions): Promise<SignedBirthRecord>;
export function runBirth(start: AnyBirthRecord, options: RunOptions): Promise<AnyBirthRecord>;
export async function runBirth(
  start: AnyBirthRecord,
  options: RunOptions,
): Promise<AnyBirthRecord> {
  const { ledger, indexer, sender, prover } = options;
  const now = options.now ?? Date.now;
  // It must cover a proof.
  const ttlMs = 300_000;
  const of = start.plan.updates.length + 1;
  // Before any send: a key from a changed PRF value would pay for waves it cannot finish.
  if (options.authority.verifyingKey.value !== start.authority.publicKey) {
    throw new AuthorityKeyMismatchError();
  }
  // A retry can pass an older copy. The stored record holds the payment in flight, the mark, and
  // the PRF wraps of the run that stopped.
  let record: AnyBirthRecord = (await loadRecord(options.store, start.address)) ?? start;
  const save = async (next: AnyBirthRecord): Promise<void> => {
    record = next;
    await writeRecord(options.store, next);
  };
  options.onProgress?.({ kind: 'planned', waves: of });

  const settle = async (): Promise<void> => {
    if (record.inFlight === undefined) return;
    const left = record.inFlight.notAfter - now();
    if (left > 0) {
      await sender.final(record.inFlight.id, { timeoutMs: left }).catch((e: unknown) => {
        // Past its TTL the old payment cannot land, so a new one is safe.
        if (!(e instanceof PassportError && e._tag === 'TimeoutError')) throw e;
      });
    }
    await save({ ...record, inFlight: undefined });
  };

  const send = async (
    build: () => Promise<Uint8Array>,
    circuits: readonly string[],
    until: 'in-block' | 'final',
  ): Promise<TransactionStatus> => {
    const report = (kind: 'proving' | 'proved' | 'submitted'): void => {
      for (const circuit of circuits) options.onProgress?.({ kind, circuit });
    };
    const status = await sender.send(
      async (callOptions) => {
        // After the build, which waits for the call inputs and can prompt.
        const bytes = await build();
        report('proving');
        const proved = await prover.prove({ stage: 'unproven', bytes }, circuits, callOptions);
        report('proved');
        return proved;
      },
      {
        account: record.address,
        until,
        timeoutMs: options.timeoutMs,
        onSubmitted: (id) => {
          report('submitted');
          return save({ ...record, inFlight: { id, notAfter: now() + ttlMs } });
        },
      },
    );
    await save({ ...record, inFlight: undefined });
    return status;
  };

  const readState = async (): Promise<Uint8Array | undefined> =>
    (await indexer.contractState(record.address))?.bytes;
  const waitFor = async <A>(read: () => Promise<A | undefined>): Promise<A> => {
    const deadline = now() + options.timeoutMs;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (now() > deadline) throw new TimeoutError(options.timeoutMs);
      await options.sleep(1_000);
    }
  };
  const counterOf = (bytes: Uint8Array): bigint =>
    ledger.ContractState.deserialize(bytes).maintenanceAuthority.counter;

  let state = await readState();
  const { activate, register } = options;
  const needsActivate = (): RangeError =>
    new RangeError('The account is not active, so the run needs `activate`.');
  const needsRegister = (): RangeError => new RangeError('A mode 1 birth needs `register`.');
  // Before any send: a run that cannot activate or register must not pay for the deploy.
  if (activate === undefined && (state === undefined || !options.booted(state))) {
    throw needsActivate();
  }
  if (record.version === 2 && record.passkey === undefined && register === undefined) {
    throw needsRegister();
  }
  const lock = options.lock ?? (<A>(_name: string, fn: () => Promise<A>): Promise<A> => fn());
  state = await lock(`mn-passport:birth:${record.address}`, async () => {
    // Another tab can deploy, register, or activate this account while this run waits.
    record = (await loadRecord(options.store, record.address)) ?? record;
    // A second birth on this device stops here, before anything is paid.
    await saveRecord(options.store, record);
    if (record.version === 2 && options.deviceKeys !== undefined) {
      record = await dropStaleDeviceKey(options.store, options.deviceKeys, record);
    }
    await settle();
    let current = await readState();
    if (current === undefined) {
      const status = await send(
        () => Promise.resolve(deployTransaction(ledger, record, ttlMs)),
        [],
        'in-block',
      );
      options.onProgress?.({ kind: 'wave', n: 1, of, status });
      current = await waitFor(readState);
    } else {
      options.onProgress?.({ kind: 'skipped', n: 1, of });
    }
    if (record.version === 2 && record.passkey === undefined) {
      if (register === undefined) throw needsRegister();
      // It saved the PRF wraps and dropped the device key, so every later save starts from it.
      const registered = await register(record);
      if (registered.address !== record.address || registered.passkey === undefined) {
        throw new RangeError('The registration gave another record.');
      }
      record = registered;
      options.onProgress?.({ kind: 'registered' });
    }

    if (!options.booted(current)) {
      if (activate === undefined) throw needsActivate();
      // A call is built from the indexer's inputs, which see a new contract only at finality.
      const status = await send(
        async () =>
          activate(
            record,
            await waitFor(() => indexer.callInputs(record.address)),
            Math.floor(ttlMs / 1000),
            save,
          ),
        [ACTIVATION_CIRCUIT[record.version === 2 ? 1 : 0]],
        'final',
      );
      // At `final`, the sender rejects a failed call with `CallFailedError`.
      await save(withoutBootSecret(record));
      options.onProgress?.({ kind: 'activated', status });
    } else if (holdsBootSecret(record)) {
      // A state from the node can show the activation before it is final. The indexer cannot.
      const inputs = await indexer.callInputs(record.address);
      if (inputs !== undefined && options.booted(inputs.state.bytes)) {
        await save(withoutBootSecret(record));
      }
    }
    return current;
  });

  const committee = ledger.ContractState.deserialize(state).maintenanceAuthority.committee;
  options.authority.requireCommittee(committee);
  // Another update can move the counter, so only the circuits on chain show that an update landed.
  const holds = (bytes: Uint8Array, circuits: readonly string[]): boolean => {
    const onChain = new Set(ledger.ContractState.deserialize(bytes).operations().map(String));
    return circuits.every((c) => onChain.has(c));
  };
  await lock(`mn-passport:birth:${record.address}`, async () => {
    record = (await loadRecord(options.store, record.address)) ?? record;
    await settle();
    let latest = (await readState()) ?? state;
    for (const [i, circuits] of record.plan.updates.entries()) {
      if (holds(latest, circuits)) {
        options.onProgress?.({ kind: 'skipped', n: i + 2, of });
        continue;
      }
      const at = counterOf(latest);
      const status = await send(
        () =>
          updateTransaction(ledger, record, options.authority, i, at, options.verifierKey, ttlMs),
        [],
        'in-block',
      );
      options.onProgress?.({ kind: 'wave', n: i + 2, of, status });
      latest = await waitFor(async () => {
        const bytes = await readState();
        return bytes !== undefined && holds(bytes, circuits) ? bytes : undefined;
      });
    }
  });
  // Owner calls build from `callInputs`, which can be behind the state that `readState` gives.
  const deployed = record.plan.updates.flat();
  await waitFor(async () => {
    const inputs = await indexer.callInputs(record.address);
    return inputs !== undefined && holds(inputs.state.bytes, deployed) ? inputs : undefined;
  });
  options.onProgress?.({ kind: 'done' });
  return record;
}
