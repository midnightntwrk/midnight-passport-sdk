import {
  MetadataConflictError,
  RefusalError,
  sameBytes,
  toHex,
  type AccountMetadata,
  type CallOptions,
  type KeyProvider,
  type Prover,
  type Sender,
} from '@midnight-ntwrk/mn-passport-core';
import type {
  K256OwnerSigner,
  OwnerSigner,
  SignedCallInput,
  SignedState,
} from '@midnight-ntwrk/mn-passport-core/chain';
import { liveCounter } from './account.js';
import { ascii, fromAscii, fromHex } from './bytes.js';
import { contractPoint } from './deploy/birth.js';

/**
 * How the provider says it keeps the key to the Passport app. Passport cannot check it. `key`: no
 * other origin can use the key or session. `policy`: the provider refuses each ACC owner operation
 * from another origin. `environment-and-origin`: the key lives in a provider environment that only
 * the Passport origin may call.
 */
export type KeyIsolation = 'key' | 'policy' | 'environment-and-origin' | 'none';

// A plain JS caller can pass no value at all, so the rule lists what passes.
const ISOLATED: readonly KeyIsolation[] = ['key', 'policy', 'environment-and-origin'];

export type K256KeyProvider = Extract<KeyProvider, { readonly scheme: 'k256' }>;

/** The parts of the compiled ACC module that find a k256 device entry. */
export interface AccK256Module {
  readonly pureCircuits: {
    derive_device_entry_with_k256(
      self: { readonly bytes: Uint8Array },
      pk: ReturnType<typeof contractPoint>,
      envelope: bigint,
      epoch: bigint,
      counter: bigint,
    ): Uint8Array;
  };
}

export type BackupKeyReason = 'not-isolated' | 'envelope' | 'not-enrolled';

/** The key cannot be or is not a backup owner key of this account. Nothing was sent. */
export class BackupKeyRefusedError extends RefusalError {
  static {
    this.prototype.name = 'BackupKeyRefusedError';
  }

  readonly _tag = 'BackupKeyRefusedError' as const;
  readonly code = 'BACKUP_KEY_REFUSED' as const;
  readonly action = 'stop' as const;
  readonly reason: BackupKeyReason;

  constructor(reason: BackupKeyReason) {
    super(`The key cannot sign as a backup owner key: ${reason}.`);
    this.reason = reason;
  }
}

/** The backup record is invalid, belongs to another account or failed verification. */
export class BackupMetadataMismatchError extends RefusalError {
  static {
    this.prototype.name = 'BackupMetadataMismatchError';
  }

  readonly _tag = 'BackupMetadataMismatchError' as const;
  readonly code = 'BACKUP_METADATA_MISMATCH' as const;
  readonly action = 'retry' as const;

  constructor() {
    super('The backup key metadata does not match what Passport wrote.');
  }
}

const NAMESPACE = 'passport:backup-key';

const k256Entry = (
  module: AccK256Module,
  address: string,
  publicKey: Uint8Array,
  epoch: bigint,
  counter: bigint,
): Uint8Array =>
  module.pureCircuits.derive_device_entry_with_k256(
    { bytes: fromHex(address) },
    contractPoint(publicKey),
    0n,
    epoch,
    counter,
  );

const liveK256Counter = (
  module: AccK256Module,
  publicKey: Uint8Array,
  state: Pick<SignedState, 'address' | 'authNonce' | 'deviceEpoch' | 'devices'>,
): bigint | undefined =>
  liveCounter(state, (counter) =>
    k256Entry(module, state.address, publicKey, state.deviceEpoch, counter),
  );

/**
 * The key as an owner signer on envelope 0. It reads the public key once, which can prompt. A
 * provider on another envelope rejects before that prompt.
 */
export async function k256Signer(input: {
  readonly provider: K256KeyProvider;
  readonly module: AccK256Module;
  readonly options?: CallOptions;
}): Promise<K256OwnerSigner> {
  const { provider, module } = input;
  if (provider.envelope !== 0) throw new BackupKeyRefusedError('envelope');
  const publicKey = (await provider.publicKey(input.options)).slice();
  if (publicKey.length !== 64) throw new RangeError('A k256 public key is 64 bytes.');
  return {
    arm: 'k256',
    publicKey: publicKey.slice(),
    async authorize(challenge, state, options) {
      const useCounter = liveK256Counter(module, publicKey, state);
      if (useCounter === undefined) throw new BackupKeyRefusedError('not-enrolled');
      // The provider hashes `c` itself: envelope 0 signs `SHA-256(c)`.
      const signed = await provider.sign(challenge, options);
      if (signed.scheme !== 'k256' || signed.envelope !== 0) {
        throw new BackupKeyRefusedError('envelope');
      }
      return { useCounter, signature: signed.signature };
    },
  };
}

interface BackupMetadata {
  readonly v: 1;
  readonly address: string;
  /** The manifest hash of the binding. */
  readonly binding: string;
  /** Hex, 64 bytes. */
  readonly key: string;
  readonly envelope: 0;
  readonly deviceEpoch: string;
  /** Hex. The viewing key must match it. */
  readonly encKey: string;
}

const encode = (metadata: BackupMetadata): Uint8Array => ascii(JSON.stringify(metadata));

const isHex = (value: unknown, length: number): value is string =>
  typeof value === 'string' && value.length === length && /^[0-9a-f]*$/.test(value);

function decode(data: Uint8Array): BackupMetadata {
  let value: unknown;
  try {
    value = JSON.parse(fromAscii(data));
  } catch {
    throw new BackupMetadataMismatchError();
  }
  if (typeof value !== 'object' || value === null) throw new BackupMetadataMismatchError();
  const m = value as Record<string, unknown>;
  const valid =
    m.v === 1 &&
    isHex(m.address, 64) &&
    isHex(m.binding, 64) &&
    isHex(m.key, 128) &&
    m.envelope === 0 &&
    typeof m.deviceEpoch === 'string' &&
    /^\d+$/.test(m.deviceEpoch) &&
    isHex(m.encKey, 64);
  if (!valid) throw new BackupMetadataMismatchError();
  return value as BackupMetadata;
}

export interface BackupKeyInput extends SignedCallInput {
  readonly module: AccK256Module;
  readonly metadata: AccountMetadata;
}

// The chain code is a lazy chunk, as in the activation.
const chainCode = () => import('@midnight-ntwrk/mn-passport-core/chain');

async function accountState(input: SignedCallInput) {
  const { AccountMissingError, readAccountLedger, readDeviceLedger } = await chainCode();
  const read = await input.indexer.callInputs(input.address, input.options);
  if (read === undefined) throw new AccountMissingError();
  const ledger = await readAccountLedger(read.state.bytes, input.ledger);
  const { device_epoch: deviceEpoch, devices } = readDeviceLedger(ledger);
  const state = { address: input.address, authNonce: ledger.auth_nonce, deviceEpoch, devices };
  return { bytes: read.state.bytes, encKey: ledger.enc_key, state };
}

export interface EnrollOptions extends BackupKeyInput {
  readonly provider: K256KeyProvider;
  readonly isolation: KeyIsolation;
  /** The passkey that approves the `add_device`. */
  readonly passkey: OwnerSigner;
  readonly prover: Pick<Prover, 'prove'>;
  readonly sender: Pick<Sender, 'send'>;
  readonly timeoutMs: number;
}

/**
 * Enrolls the provider's key as a backup owner key on envelope 0, with one passkey prompt, then
 * writes the metadata. A key that is already live skips the passkey prompt and only repairs
 * missing or stale metadata. The account needs `add_device_with_k256` for recovery.
 */
export async function enrollBackupKey(options: EnrollOptions): Promise<Uint8Array> {
  if (!ISOLATED.includes(options.isolation)) throw new BackupKeyRefusedError('not-isolated');
  if (options.provider.envelope !== 0) throw new BackupKeyRefusedError('envelope');
  // Keep the revision from before enrollment. A later read could accept a competing backup.
  const { metadata } = options;
  const old = await metadata.read(NAMESPACE, options.options);
  if (old && decode(old.data).address !== options.address) throw new BackupMetadataMismatchError();
  const before = await accountState(options);
  const { publicKey } = await k256Signer(options);
  const { address, deviceEpoch } = before.state;
  const live = liveK256Counter(options.module, publicKey, before.state) !== undefined;
  if (!live) {
    const { buildDeviceCall, checkAccCircuits } = await chainCode();
    await checkAccCircuits(options.artifact, before.bytes, ['add_device_with_k256']);
    const entry = k256Entry(options.module, address, publicKey, deviceEpoch, 0n);
    await options.sender.send(
      async (callOptions) => {
        const built = await buildDeviceCall(
          { ...options, signer: options.passkey, options: callOptions },
          { operation: 'add_device', entry },
        );
        return options.prover.prove(built.transaction, [built.circuit], callOptions);
      },
      {
        account: address,
        until: 'final',
        timeoutMs: options.timeoutMs,
        ...(options.options?.signal ? { signal: options.options.signal } : {}),
      },
    );
  }
  const data = encode({
    v: 1,
    address,
    binding: options.artifact.binding.manifestHash,
    key: toHex(publicKey),
    envelope: 0,
    deviceEpoch: deviceEpoch.toString(),
    encKey: toHex(before.encKey),
  });
  if (live && old && sameBytes(old.data, data)) {
    // Another device may have changed the entry during the account or key lookup.
    const current = await metadata.read(NAMESPACE, options.options);
    if (current?.revision !== old.revision || !sameBytes(current.data, data)) {
      throw new MetadataConflictError(NAMESPACE);
    }
    return publicKey;
  }
  const written = await metadata.write(NAMESPACE, data, old?.revision, options.options);
  if (!sameBytes(written.data, data)) throw new BackupMetadataMismatchError();
  return publicKey;
}

export type BackupKeyState =
  | { readonly state: 'none' }
  | {
      readonly state: 'enrolled';
      readonly publicKey: Uint8Array;
      /** `false` after a viewing-key rotation or a binding change: write it again. */
      readonly current: boolean;
    };

/**
 * Reads the metadata, then the chain. No prompt. `none` when there is no entry or its key is no
 * live device. An entry that Passport did not write rejects with `BackupMetadataMismatchError`.
 */
export async function readBackupKey(input: BackupKeyInput): Promise<BackupKeyState> {
  const entry = await input.metadata.read(NAMESPACE, input.options);
  if (entry === undefined) return { state: 'none' };
  const stored = decode(entry.data);
  if (stored.address !== input.address) throw new BackupMetadataMismatchError();
  const publicKey = fromHex(stored.key);
  const { encKey, state } = await accountState(input);
  if (liveK256Counter(input.module, publicKey, state) === undefined) return { state: 'none' };
  const current =
    stored.binding === input.artifact.binding.manifestHash &&
    stored.deviceEpoch === state.deviceEpoch.toString() &&
    stored.encKey === toHex(encKey);
  return { state: 'enrolled', publicKey, current };
}
