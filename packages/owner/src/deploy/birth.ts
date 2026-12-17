import type {
  ConstructorContext,
  JubjubPoint,
  Secp256r1Point,
} from '@midnight-ntwrk/compact-runtime';
import type { WebAuthnPolicy } from '@midnight-ntwrk/mn-passport-core';
import { VETO_WINDOW_SECONDS } from '@midnight-ntwrk/mn-passport-protocol';
import { ascii, fromHex } from '../bytes.js';
import { PassportError, toHex } from '@midnight-ntwrk/mn-passport-core';
import {
  AuthorityKey,
  AuthorityKeyMismatchError,
  createViewingKey,
  openViewingKey,
  prfInputs,
  takePrf,
  type Kernel,
  type PrfInputs,
  type PrfResult,
  type SecretHandle,
  type WrappedKey,
  type WrapSource,
} from '../kernel/index.js';
import type { BirthPlan } from './plan.js';
import { VERIFIER_KEY_VERSION, type Ledger } from './price.js';
import type { SignedBirthRecord } from './record.js';

/** A session's passkey: the record names its key and policy. The adapter reads its PRF. */
export interface SessionPasskey {
  /** One prompt. */
  readPrf(inputs: Partial<PrfInputs>): Promise<PrfResult>;
}

export class ViewingWrapError extends PassportError {
  readonly _tag = 'ViewingWrapError';
  readonly code = 'VIEWING_WRAP_MISMATCH';

  constructor() {
    super("This passkey's PRF does not open the account's viewing wrap.");
    this.name = 'ViewingWrapError';
  }
}

/** One prompt. Refuses a record whose secrets are still under the device key. */
export async function readSessionPrf(
  passkey: SessionPasskey,
  record: SignedBirthRecord,
  which: 'first' | 'second',
): Promise<Uint8Array> {
  if (record.deviceKey !== undefined) {
    throw new RangeError('The record has no passkey yet.');
  }
  const { first, second } = await prfInputs();
  const result = await passkey.readPrf(which === 'first' ? { first } : { second });
  return takePrf(result, which);
}

/** One PRF prompt, for a resume or an addition in a later session. */
export async function openAuthority(
  ledger: Ledger,
  passkey: SessionPasskey,
  record: SignedBirthRecord,
): Promise<AuthorityKey> {
  const key = await AuthorityKey.open(ledger, await readSessionPrf(passkey, record, 'first'), {
    publicKey: fromHex(record.authority.publicKey),
    wrap: fromHex(record.authority.wrap),
  });
  if (key === undefined) throw new AuthorityKeyMismatchError();
  return key;
}

/** One PRF prompt. The kernel holds the viewing secret from then on. */
export async function openViewing(
  kernel: Kernel,
  passkey: SessionPasskey,
  record: SignedBirthRecord,
): Promise<SecretHandle> {
  const secret = await openViewingKey(await readSessionPrf(passkey, record, 'second'), {
    publicKey: fromHex(record.viewing.publicKey),
    wrap: fromHex(record.viewing.wrap),
  });
  if (secret === undefined) throw new ViewingWrapError();
  return kernel.holdSecret(secret);
}

export interface ContractPolicy {
  readonly rp_id_hash: Uint8Array;
  readonly origin: Uint8Array;
}

/** The constructor of the compiled ACC module. The app bundles the module. */
export interface AccBirthModule {
  readonly contract: {
    initialState(
      context: ConstructorContext<object>,
      boot: Uint8Array,
      encryptionKey: Uint8Array,
      recoveryPk: JubjubPoint,
      recoveryWrap: Uint8Array,
      vetoWindowSeconds: bigint,
      bootstrapMode: bigint,
      bootstrapNetwork: Uint8Array,
    ): Promise<{ readonly currentContractState: { serialize(): Uint8Array } }>;
  };
}

export interface BirthOptions {
  readonly ledger: Ledger;
  readonly kernel: Kernel;
  readonly plan: BirthPlan;
  readonly verifierKey: (circuit: string) => Promise<Uint8Array>;
  readonly networkId: string;
  readonly randomBytes: (length: number) => Uint8Array;
}

const big = (bytes: Uint8Array): bigint => BigInt(`0x${toHex(bytes)}`);

export function contractPoint(publicKey: Uint8Array): Secp256r1Point {
  if (publicKey.length !== 64) throw new RangeError('A p256 public key is 64 bytes.');
  return { x: big(publicKey.subarray(0, 32)), y: big(publicKey.subarray(32)), identity: false };
}

export function contractPolicy(policy: WebAuthnPolicy): ContractPolicy {
  return { rp_id_hash: policy.rpIdHash, origin: ascii(policy.origin) };
}

export async function holdViewing(
  kernel: Kernel,
  source: WrapSource,
): Promise<{ readonly viewing: WrappedKey; readonly handle: SecretHandle }> {
  let handle: SecretHandle | undefined;
  const viewing = await createViewingKey(source, (secret) => {
    handle = kernel.holdSecret(secret);
  });
  if (handle === undefined) throw new Error('The viewing secret was not held.');
  return { viewing, handle };
}

export async function construct(
  contract: AccBirthModule['contract'],
  randomBytes: (length: number) => Uint8Array,
  boot: Uint8Array,
  encryptionKey: Uint8Array,
  network: Uint8Array,
): Promise<{ readonly currentContractState: { serialize(): Uint8Array } }> {
  const runtime = await import('@midnight-ntwrk/compact-runtime');
  return contract.initialState(
    runtime.createConstructorContext({}, toHex(randomBytes(32))),
    boot,
    encryptionKey,
    // The identity point: the recover gate refuses it, so there is no birth recovery.
    { x: 0n, y: 1n },
    new Uint8Array(64),
    VETO_WINDOW_SECONDS,
    // The signed bootstrap: the deploy needs no passkey.
    1n,
    network,
  );
}

/** The unproven deploy: the constructor's data, the authority, and the wave 1 keys. */
export async function deployOf(
  options: Pick<BirthOptions, 'ledger' | 'plan' | 'verifierKey' | 'networkId'>,
  constructed: { readonly currentContractState: { serialize(): Uint8Array } },
  authority: AuthorityKey,
): Promise<{ readonly address: string; readonly tx: Uint8Array }> {
  const { ledger } = options;
  // Only the data: the constructor's state lists every circuit, with no keys.
  const state = new ledger.ContractState();
  state.data = ledger.ContractState.deserialize(constructed.currentContractState.serialize()).data;
  state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority(
    [authority.verifyingKey],
    1,
    0n,
  );
  for (const circuit of options.plan.waveOne) {
    const op = new ledger.ContractOperation();
    op.verifierKey = await options.verifierKey(circuit);
    state.setOperation(circuit, op);
  }
  const deploy = new ledger.ContractDeploy(state);
  const tx = ledger.Transaction.fromParts(
    options.networkId,
    undefined,
    undefined,
    ledger.Intent.new(new Date(Date.now() + 60_000)).addDeploy(deploy),
  );
  return { address: deploy.address, tx: tx.serialize() };
}

/** The record's deploy in a new intent. The nonce and so the address stay. */
export function deployTransaction(
  ledger: Ledger,
  record: SignedBirthRecord,
  ttlMs: number,
): Uint8Array {
  const old = ledger.Transaction.deserialize(
    'signature',
    'pre-proof',
    'pre-binding',
    fromHex(record.deploy),
  );
  const deploy = [...(old.intents?.values() ?? [])]
    .flatMap((intent) => intent.actions)
    .find((action) => action instanceof ledger.ContractDeploy);
  if (!(deploy instanceof ledger.ContractDeploy) || deploy.address !== record.address) {
    throw new RangeError('The record holds no deploy for its address.');
  }
  return ledger.Transaction.fromParts(
    record.networkId,
    undefined,
    undefined,
    ledger.Intent.new(new Date(Date.now() + ttlMs)).addDeploy(deploy),
  ).serialize();
}

/** Signs update `index` of the plan at `counter`, the chain's current authority counter. */
export async function updateTransaction(
  ledger: Ledger,
  record: SignedBirthRecord,
  authority: AuthorityKey,
  index: number,
  counter: bigint,
  verifierKey: (circuit: string) => Promise<Uint8Array>,
  ttlMs: number,
): Promise<Uint8Array> {
  const circuits = record.plan.updates[index];
  if (circuits === undefined) throw new RangeError(`The plan has no update ${String(index)}.`);
  const inserts = [];
  for (const circuit of circuits) {
    inserts.push(
      new ledger.VerifierKeyInsert(
        circuit,
        new ledger.ContractOperationVersionedVerifierKey(
          VERIFIER_KEY_VERSION,
          await verifierKey(circuit),
        ),
      ),
    );
  }
  const update = new ledger.MaintenanceUpdate(record.address, inserts, counter);
  const signed = update.addSignature(0n, authority.sign(update.dataToSign));
  return ledger.Transaction.fromParts(
    record.networkId,
    undefined,
    undefined,
    ledger.Intent.new(new Date(Date.now() + ttlMs)).addMaintenanceUpdate(signed),
  ).serialize();
}
