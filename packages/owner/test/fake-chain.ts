import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { webcrypto } from 'node:crypto';
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  createSender,
  nodeRefusal,
  type Broadcast,
  type CallInputs,
  type DeviceKeys,
  type Fees,
  type Indexer,
  type AccountMetadata,
  type LocalStore,
  type MetadataEntry,
  type Prover,
  type Sender,
  type TransactionResult,
} from '@midnight-ntwrk/mn-passport-core';
import type {
  AccK256Module,
  AccLookupModule,
  AccSignedBirthModule,
  SignedBirthRecord,
} from '@midnight-ntwrk/mn-passport-owner';
import { VERIFIER_KEY_HEX } from './fixtures/verifier-key.js';

export const verifierKey = async (): Promise<Uint8Array> => Buffer.from(VERIFIER_KEY_HEX, 'hex');

/** Hex. A stand-in for the compiled derivation: one entry for each address, key, epoch, and counter. */
export const fakeEntry = (
  address: string,
  pk: { readonly x: bigint; readonly y: bigint },
  epoch: bigint,
  counter: bigint,
): string =>
  createHash('sha256')
    .update([address, pk.x, pk.y, epoch, counter].map(String).join(':'))
    .digest('hex');

export const fakePureCircuits: AccLookupModule['pureCircuits'] = {
  derive_device_entry_with_p256: (self, pk, _policy, epoch, counter) =>
    Buffer.from(fakeEntry(Buffer.from(self.bytes).toString('hex'), pk, epoch, counter), 'hex'),
};

/** The k256 entry of the fake: the envelope is part of the key, as in the contract. */
export const fakeK256Circuits: AccK256Module['pureCircuits'] = {
  derive_device_entry_with_k256: (self, pk, envelope, epoch, counter) =>
    Buffer.from(
      fakeEntry(
        Buffer.from(self.bytes).toString('hex'),
        { x: pk.x, y: pk.y + envelope },
        epoch,
        counter,
      ),
      'hex',
    ),
};

/** Whole-entry writes with revisions. The provider fake of the WaaS adapter replaces it. */
export function memoryMetadata(): AccountMetadata & { readonly writes: MetadataEntry[] } {
  const entries = new Map<string, MetadataEntry>();
  const writes: MetadataEntry[] = [];
  return {
    maxEntryBytes: 1024,
    writes,
    read: async (namespace) => entries.get(namespace),
    write: async (namespace, data, revision) => {
      assert.equal(
        revision,
        entries.get(namespace)?.revision,
        'a write names the revision it read',
      );
      const entry = { namespace, revision: (revision ?? 0) + 1, data: data.slice() };
      entries.set(namespace, entry);
      writes.push(entry);
      return entry;
    },
    delete: async (namespace) => void entries.delete(namespace),
  };
}

/** The activation builder of a test returns these bytes, so the fake chain can tell it apart. */
export const ACTIVATION = Uint8Array.of(0xac);

export type Kind = 'deploy' | 'activation' | `update@${string}`;

const block = { height: 1, hash: '00'.repeat(32) };

/** Two stores on one `entries` map act as one store before and after a reload. */
export function memoryStore(entries = new Map<string, Uint8Array>()): LocalStore {
  return {
    get: async (key) => entries.get(key),
    set: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
    keys: async () => [...entries.keys()],
    wipe: async () => entries.clear(),
  };
}

/** Real non-extractable Web Crypto keys, kept in memory as IndexedDB would keep them. */
export function memoryDeviceKeys(keys = new Map<string, webcrypto.CryptoKey>()): DeviceKeys & {
  readonly keys: Map<string, webcrypto.CryptoKey>;
} {
  return {
    keys,
    async create(name) {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
      keys.set(name, key);
      return key;
    },
    get: async (name) => keys.get(name),
    delete: async (name) => void keys.delete(name),
  };
}

/**
 * One node, sponsor, and indexer for the owner tests. It applies deploys and updates as the ledger
 * would. Its `sender` is the real send loop of core.
 */
export class FakeChain {
  state: ledger.ContractState | undefined;
  booted = false;
  /** The kinds that landed, in order. */
  readonly sent: Kind[] = [];
  /** Every submit, also a refused one. */
  readonly submits: { readonly id: string; readonly kind: Kind; readonly bytes: Uint8Array }[] = [];
  activationResult: TransactionResult = 'succeeded';
  /** The submit of this kind lands, then throws, as a page that closes would. */
  stopAfter: Kind | undefined;
  /** The node refuses the first submit of this kind, as it refuses an intent past its TTL. */
  refuseOnce: Kind | undefined;
  /** What the indexer shows for a paid transaction from an earlier run. */
  earlier: 'lands' | 'lost' = 'lost';
  pendingDeploy: ledger.ContractDeploy | undefined;
  finals = 0;
  /** While `true`, `callInputs` keeps the state it last gave, as an indexer behind the node. */
  indexerBehind = false;
  #indexed: ledger.ContractState | undefined;
  readonly #landed = new Map<string, TransactionResult>();
  #paid = 0;

  readonly indexer: Indexer = {
    contractState: async (address) =>
      this.state && { address, bytes: this.state.serialize(), block },
    callInputs: async (address): Promise<CallInputs | undefined> => {
      if (!this.indexerBehind) this.#indexed = this.state;
      return (
        this.#indexed && {
          state: { address, bytes: this.#indexed.serialize(), block },
          ledgerParameters: new Uint8Array(),
          zswapChainState: new Uint8Array(),
          block,
        }
      );
    },
    ledgerParameters: () => Promise.reject(new Error('not used')),
    zswapEvents: () => Promise.reject(new Error('not used')),
    contractActions: () => Promise.reject(new Error('not used')),
    transaction: () => Promise.reject(new Error('not used')),
    latestBlockTime: () => Promise.reject(new Error('not used')),
    unshieldedOutputs: () => Promise.reject(new Error('not used')),
    watchContract: () => {
      throw new Error('not used');
    },
    watchTransaction: (id) => ({
      current: () => undefined,
      subscribe: (listener) => {
        this.finals++;
        if (this.earlier === 'lands') {
          if (this.pendingDeploy && !this.state) this.state = this.pendingDeploy.initialState;
          listener({ found: true, value: { id, level: 'final', block, result: 'succeeded' } });
        }
        return () => undefined;
      },
    }),
  };

  /** The circuits of each proof that names some. */
  readonly proved: (readonly string[])[] = [];

  readonly prover: Prover = {
    prove: async (tx, circuits) => {
      if (circuits.length > 0) this.proved.push(circuits);
      return { stage: 'proven', bytes: tx.bytes };
    },
  };

  readonly fees: Fees = {
    pay: async (tx) => ({
      stage: 'paid',
      bytes: tx.bytes,
      id: `tx${String(++this.#paid)}`,
      submitBy: undefined,
    }),
  };

  readonly broadcast: Broadcast = {
    submit: async (tx, options) => {
      if (!this.#landed.has(tx.id)) {
        const kind = this.kindOf(tx.bytes);
        this.submits.push({ id: tx.id, kind, bytes: tx.bytes });
        if (this.refuseOnce === kind) {
          this.refuseOnce = undefined;
          throw nodeRefusal(['Custom error: 228']) ?? new Error('not a refusal');
        }
        this.apply(tx.bytes);
        this.sent.push(kind);
        this.#landed.set(tx.id, this.resultOf(kind));
        if (this.stopAfter === kind) throw new Error('the page closed');
      }
      const result = options.until === 'final' ? this.#landed.get(tx.id) : undefined;
      return { id: tx.id, level: options.until, block, result };
    },
  };

  // A lost payment is given up at once, so that no test waits for a timer.
  readonly sender: Sender = createSender(this, { lostWaitMs: 0, contentionPauseMs: 0 });

  /** Lands a transaction that no run sent, as another tool would. */
  landOutside(bytes: Uint8Array): void {
    this.apply(bytes);
  }

  private resultOf(kind: Kind): TransactionResult {
    return kind === 'activation' ? this.activationResult : 'succeeded';
  }

  private actionOf(bytes: Uint8Array) {
    const tx = ledger.Transaction.deserialize('signature', 'pre-proof', 'pre-binding', bytes);
    return [...(tx.intents?.values() ?? [])].flatMap((intent) => intent.actions)[0];
  }

  private kindOf(bytes: Uint8Array): Kind {
    if (bytes.length === 1 && bytes[0] === ACTIVATION[0]) return 'activation';
    const action = this.actionOf(bytes);
    if (action instanceof ledger.ContractDeploy) return 'deploy';
    if (action instanceof ledger.MaintenanceUpdate) return `update@${String(action.counter)}`;
    throw new Error('unknown');
  }

  private apply(bytes: Uint8Array): void {
    if (bytes.length === 1 && bytes[0] === ACTIVATION[0]) {
      if (this.activationResult === 'succeeded') this.booted = true;
      return;
    }
    const action = this.actionOf(bytes);
    if (action instanceof ledger.ContractDeploy) {
      this.state = action.initialState;
      return;
    }
    if (!(action instanceof ledger.MaintenanceUpdate) || !this.state) throw new Error('unknown');
    const authority = this.state.maintenanceAuthority;
    const [signed] = action.signatures;
    const [member] = authority.committee;
    if (
      action.counter !== authority.counter ||
      !signed ||
      !member ||
      !ledger.verifySignature(member, action.dataToSign, signed[1])
    ) {
      throw new Error('the node refuses the update');
    }
    const next = new ledger.ContractState();
    next.data = this.state.data;
    for (const name of this.state.operations()) {
      const op = this.state.operation(name);
      if (op) next.setOperation(name, op);
    }
    for (const insert of action.updates) {
      if (!(insert instanceof ledger.VerifierKeyInsert)) throw new Error('unknown');
      const op = new ledger.ContractOperation();
      op.verifierKey = Buffer.from(VERIFIER_KEY_HEX, 'hex');
      next.setOperation(insert.operation, op);
    }
    next.maintenanceAuthority = new ledger.ContractMaintenanceAuthority(
      authority.committee,
      authority.threshold,
      authority.counter + 1n,
    );
    this.state = next;
  }
}

/**
 * A record for a deploy with no constructor data: the run never reads the data. Its passkey is
 * registered, and its temporary wrap waits for the activation.
 */
export function testRecord(
  committee: ledger.SignatureVerifyingKey,
  wrap = '00',
): SignedBirthRecord {
  const state = new ledger.ContractState();
  state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority([committee], 1, 0n);
  const op = new ledger.ContractOperation();
  op.verifierKey = Buffer.from(VERIFIER_KEY_HEX, 'hex');
  state.setOperation('activate_initial_passkey', op);
  const deploy = new ledger.ContractDeploy(state);
  const tx = ledger.Transaction.fromParts(
    'undeployed',
    undefined,
    undefined,
    ledger.Intent.new(new Date(Date.now() + 60_000)).addDeploy(deploy),
  );
  return {
    version: 2,
    networkId: 'undeployed',
    address: deploy.address,
    deploy: Buffer.from(tx.serialize()).toString('hex'),
    plan: {
      waveOne: ['activate_initial_passkey'],
      updates: [['add_device_with_p256'], ['remove_device_with_p256', 'issue_grant_with_p256']],
    },
    network: '01'.repeat(32),
    boot: '02'.repeat(32),
    policy: { rpIdHash: '00'.repeat(32), origin: '' },
    deviceKey: undefined,
    staleDeviceKey: undefined,
    authority: { publicKey: committee.value, wrap },
    viewing: { publicKey: '00'.repeat(32), wrap: '00' },
    temporary: { publicKey: '00'.repeat(64), wrap: '00' },
    passkey: { credentialId: '07', publicKey: '00'.repeat(64) },
    registering: undefined,
    approval: undefined,
    inFlight: undefined,
  };
}

/** The same record before its passkey is registered: its wraps are under a device key. */
export function testUnregisteredRecord(record: SignedBirthRecord): SignedBirthRecord {
  return { ...record, deviceKey: 'birth:00', passkey: undefined };
}

const fill = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);

/** A mode 1 ACC module with no compiled code. `sent` gets the constructor arguments and the boot key. */
export function stubModule(
  sent: { args: unknown[]; bootKey: unknown; signatures?: number } = {
    args: [],
    bootKey: undefined,
  },
): AccSignedBirthModule {
  return {
    contract: {
      initialState: async (...args) => {
        sent.args = args.slice(1);
        return {
          currentContractState: { serialize: () => new ledger.ContractState().serialize() },
        };
      },
    },
    pureCircuits: {
      derive_bootstrap_network: (_length, _id, genesisHash, height, anchor) => {
        assert.deepEqual([height, anchor], [0n, genesisHash], 'the default anchor is genesis');
        return genesisHash.map((b) => b + 1);
      },
      derive_signed_boot_commitment: (_network, temporaryPk) => {
        sent.bootKey = temporaryPk;
        return fill(4);
      },
      challenge_signed_boot_jubjub: () => {
        sent.signatures = (sent.signatures ?? 0) + 1;
        return fill(0);
      },
      compute_public_point_with_jubjub: (scalar) => ({ x: scalar, y: scalar + 1n }),
      // Bound to the passkey, so an approval of another key does not match.
      derive_signed_boot_intent: (_network, _address, _boot, passkey) =>
        fill(Number(passkey.x % 256n)),
      challenge_signed_boot_passkey: (intent) => intent.map((byte) => byte ^ 0xff),
    },
  };
}
