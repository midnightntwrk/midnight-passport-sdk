import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ContractState as RuntimeState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  Event,
  ZswapChainState,
  ZswapInput,
  ZswapOffer,
  ZswapOutput,
} from '@midnightntwrk/ledger-v9';
import {
  CallFailedError,
  encodePaymentAddress,
  nodeRefusal,
  sealInboxEntry,
  toHex,
  type BlockRef,
  type CoinDescription,
  type ContractAction,
  type DeviceKeys,
  type Indexer,
  type Sender,
  type TransactionResult,
  type TransactionStatus,
} from '@midnight-ntwrk/mn-passport-core';
import {
  DepositTargetError,
  type BuiltDeposit,
  type BuiltOwnerCall,
  type OwnerCall,
} from '@midnight-ntwrk/mn-passport-core/chain';
import * as L from '@midnightntwrk/ledger-v9';
import { memoryStore } from './memory-store.js';

/** The process stopped: every later write fails, and nothing more reaches the chain. */
export class Crash extends Error {}

// A real block's events, so the change coin's tree position decodes as on a node.
const fixture = JSON.parse(
  readFileSync(new URL('../test/fixtures/deposit-events.json', import.meta.url), 'utf8'),
) as {
  address: string;
  coin: { nonce: string; color: string; value: string };
  events: string[];
};
const hex = (text: string) => new Uint8Array(Buffer.from(text, 'hex'));
export const ADDRESS = fixture.address;
/** The account that a relayed payment pays. */
export const PAYEE = 'be'.repeat(32);
/** The change coin of each spend, with the value that is left. */
export const CHANGE: CoinDescription = {
  nonce: hex(fixture.coin.nonce),
  color: hex(fixture.coin.color),
  value: BigInt(fixture.coin.value),
};

const info = (coin: CoinDescription) => ({
  type: toHex(coin.color),
  nonce: toHex(coin.nonce),
  value: coin.value,
});
const commitment = (coin: CoinDescription) =>
  ZswapOutput.newContractOwned(info(coin), undefined, ADDRESS).commitment;
/** As the spend builds it: from a tree where the coin is not the first leaf. */
const nullifier = (coin: CoinDescription) => {
  let tree = new ZswapChainState();
  for (const leaf of [{ ...coin, value: coin.value + 1n }, coin]) {
    const out = ZswapOutput.newContractOwned(info(leaf), undefined, ADDRESS);
    [tree] = tree.tryApply(ZswapOffer.fromOutput(out, toHex(leaf.color), leaf.value));
  }
  tree = tree.postBlockUpdate(new Date(0), 0n);
  const input = { ...info(coin), mt_index: 1n };
  return ZswapInput.newContractOwned(input, undefined, ADDRESS, tree).nullifier;
};

// The fixture block's own input and output events, with new fields written in.
const [inputEvent = '', , outputEvent = ''] = fixture.events;
const content = (text: string) => Event.deserialize(hex(text)).content;
const decoded = (text: string) => {
  const bytes = hex(text);
  Event.deserialize(bytes);
  return bytes;
};
const spentEvent = (coin: CoinDescription) => {
  const was: unknown = Reflect.get(content(inputEvent), 'nullifier');
  assert.ok(typeof was === 'string');
  return decoded(inputEvent.replace(was, nullifier(coin)));
};
const scale = (n: bigint) => {
  const v = Number(n) << 2;
  return Buffer.from(n < 64n ? [v] : [(v | 1) & 0xff, v >> 8]).toString('hex');
};
const createdEvent = (coin: CoinDescription, mtIndex: bigint) => {
  assert.ok(mtIndex < 1n << 14n);
  // The output's body has a SCALE length, and the position ends it.
  const at = outputEvent.indexOf('04002101') + 4;
  const body = outputEvent.slice(at + 4, -2).replace(commitment(CHANGE), commitment(coin));
  const index = scale(mtIndex);
  const length = scale(BigInt((body.length + index.length) / 2));
  return decoded(outputEvent.slice(0, at) + length + body + index);
};
const emptyState = new RuntimeState().serialize();

export function memoryDeviceKeys(): DeviceKeys & { readonly keys: Map<string, unknown> } {
  const keys = new Map<string, webcrypto.CryptoKey>();
  return {
    keys,
    async create(name) {
      const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
      keys.set(name, key);
      return key;
    },
    get: (name) => Promise.resolve(keys.get(name)),
    delete: (name) => Promise.resolve(void keys.delete(name)),
  };
}

export interface FakeChainOptions {
  /** The n-th local write of any key, from 1, crashes the process. */
  crashAtWrite?: number;
  /** The n-th transaction, from 1, lands and then the process crashes. */
  crashAfterLanding?: number;
  /** The n-th transaction meets a competing state change and fails at `final`, fee charged. */
  failAt?: number;
  /** The n-th transaction is submitted, then the process crashes, and it never lands. */
  lostAt?: number;
  /** The most actions that one history read gives, as the indexer's 500. */
  actionCap?: number;
  /** Each deposit into this account fails at `final`, and the wallet keeps its coin. */
  failDepositTo?: 'payee' | 'payer';
  /** The payee address holds no account, so its deposit does not build. */
  payeeMissing?: boolean;
  /** The node refuses the n-th transaction, from 1, before it goes out. */
  refusedAt?: number;
}

// A proven transaction with no proof in it that takes `value` NIGHT, as a deposit call does.
async function takes(value: bigint): Promise<Uint8Array> {
  const intent = L.Intent.new(new Date(Date.now() + 600_000));
  const owner = L.addressFromKey(L.signatureVerifyingKey(L.sampleSigningKey()));
  intent.fallibleUnshieldedOffer = L.UnshieldedOffer.new([], [{ value, owner, type: NIGHT }], []);
  const unused = () => Promise.reject(new Error('no proof in this transaction'));
  const provider = {
    lookupKey: () => Promise.resolve(undefined),
    getParams: unused,
    check: unused,
    prove: unused,
  };
  const tx = L.Transaction.fromParts('undeployed', undefined, undefined, intent);
  return (await tx.prove(provider, L.CostModel.initialCostModel())).serialize();
}
const NIGHT = '00'.repeat(32);

export function crashCases(chain: { writes: number; txs: { size: number } }): FakeChainOptions[] {
  assert.ok(chain.writes > 0);
  assert.equal(chain.txs.size, 2);
  return [
    ...Array.from({ length: chain.writes }, (_, i) => ({ crashAtWrite: i + 1 })),
    { crashAfterLanding: 1 },
    { crashAfterLanding: 2 },
  ];
}

export function expectedCrash(error: unknown): void {
  if (error instanceof Crash || (error instanceof Error && error.cause instanceof Crash)) return;
  throw error;
}

export function fakeChain(options: FakeChainOptions = {}) {
  const pair = generateKeyPairSync('x25519');
  const der = pair.publicKey.export({ format: 'der', type: 'spki' });
  const secret = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  const chain = {
    encKey: new Uint8Array(der.subarray(der.length - 32)),
    encSecret: new Uint8Array(secret.subarray(secret.length - 32)),
    authNonce: 0n,
    inbox: [] as Uint8Array[],
    /** coin id → tree position, for coins the account holds on chain. */
    live: new Map<string, bigint>(),
    /** The next free tree position. */
    tree: 0n,
    unshielded: 0n,
    /** The payee account's NIGHT. */
    payee: 0n,
    /** wallet address → the unspent value of the coin that a relayed send gave it. */
    wallets: new Map<string, bigint>(),
    /** The coins that each transaction gave to wallets. */
    outputs: new Map<
      string,
      { owner: string; color: string; value: bigint; intentHash: string; outputNo: number }[]
    >(),
    txs: new Map<string, TransactionStatus>(),
    /** The time of the indexer's latest block. */
    time: 1_000,
    prompts: 0,
    dead: false,
    writes: 0,
    /** Change coins that a spend made. */
    changes: 0,
    /** The circuit of each transaction that ran. */
    log: [] as string[],
    /** Oldest first. The deploy is in block 1. */
    actions: [] as ContractAction[],
    /** The Zswap events of each block, by hash. */
    events: new Map<string, Uint8Array[]>(),
    /** When set, the indexer's latest block is this height, not the chain's. */
    indexedHeight: undefined as number | undefined,
    /** Indexer requests, by read. */
    reads: { callInputs: 0, contractActions: 0, zswapEvents: 0 },
  };
  const id = (coin: CoinDescription) => `${toHex(coin.nonce)}:${String(coin.value)}`;
  const blockAt = (height: number): BlockRef => ({
    height,
    hash: height.toString(16).padStart(64, '0'),
  });
  const addBlock = (
    kind: ContractAction['kind'],
    entryPoint: string | undefined,
    result: TransactionResult,
    events: Uint8Array[] = [],
  ): BlockRef => {
    const block = blockAt(chain.actions.length + 1);
    chain.events.set(block.hash, events);
    chain.actions.push({
      kind,
      entryPoint,
      hash: block.hash,
      ids: [`00${block.hash}`],
      block,
      time: block.height * 1_000,
      result,
      zswap: { start: 0n, end: 0n },
      unshieldedBalances: new Map(),
    });
    return block;
  };
  addBlock('deploy', undefined, 'succeeded');
  const create = (coin: CoinDescription) => {
    const mtIndex = chain.tree++;
    chain.live.set(id(coin), mtIndex);
    return createdEvent(coin, mtIndex);
  };
  // The fake sender sends the call or the deposit that its build made last.
  type Built =
    | (OwnerCall & { authNonce: bigint })
    | { circuit: 'deposit'; to: string; amount: bigint; wallet: string | undefined };
  let built: Built | undefined;
  const die = (): never => {
    chain.dead = true;
    throw new Crash();
  };

  const deviceKeys = memoryDeviceKeys();
  const local = memoryStore(() => {
    if (chain.dead || ++chain.writes === options.crashAtWrite) die();
  });

  const build = (call: OwnerCall): Promise<BuiltOwnerCall> => {
    chain.prompts++;
    built = { ...call, authNonce: chain.authNonce };
    const left = call.circuit === 'withdraw_shielded' ? call.coin.value - call.amount : 0n;
    return Promise.resolve({
      transaction: { stage: 'unproven', bytes: new Uint8Array(1) },
      circuit: `${call.circuit}_with_p256`,
      change: left > 0n ? { ...CHANGE, value: left } : undefined,
      authNonce: chain.authNonce,
    });
  };

  const deposit = async (
    to: string,
    { amount }: { readonly amount: bigint },
  ): Promise<BuiltDeposit> => {
    if (to === PAYEE && options.payeeMissing) throw new DepositTargetError();
    built = { circuit: 'deposit', to, amount, wallet: undefined };
    const bytes = await takes(amount);
    return {
      transaction: { stage: 'unproven', bytes },
      coin: undefined,
    };
  };

  // Runs the call as the contract does, and gives its result and its Zswap events.
  const run = (call: Built, signed: Uint8Array): [TransactionResult, Uint8Array[]] => {
    if (call.circuit === 'deposit') {
      if (options.failDepositTo === (call.to === PAYEE ? 'payee' : 'payer'))
        return ['partly-failed', []];
      // The wallet that signed the input is the one whose coin it spends.
      const tx = L.Transaction.deserialize('signature', 'proof', 'pre-binding', signed);
      const input = [...(tx.intents?.values() ?? [])][0]?.fallibleUnshieldedOffer?.inputs[0];
      const wallet =
        input &&
        encodePaymentAddress(
          { kind: 'unshielded', address: Buffer.from(L.addressFromKey(input.owner), 'hex') },
          'undeployed',
        );
      if (wallet === undefined || chain.wallets.get(wallet) !== call.amount) return ['failed', []];
      chain.wallets.set(wallet, 0n);
      chain.log.push(call.to === PAYEE ? 'deposit' : 'return');
      if (call.to === PAYEE) chain.payee += call.amount;
      else chain.unshielded += call.amount;
      return ['succeeded', []];
    }
    if (call.authNonce !== chain.authNonce) return ['failed', []];
    chain.log.push(call.circuit);
    const events: Uint8Array[] = [];
    if (call.circuit === 'append_inbox') chain.inbox.push(call.entry.slice());
    else if (call.circuit === 'withdraw_unshielded') {
      if (chain.unshielded < call.amount) return ['partly-failed', []];
      chain.unshielded -= call.amount;
      const owner = encodePaymentAddress(call.recipient, 'undeployed');
      chain.wallets.set(owner, call.amount);
      gave = {
        owner,
        color: toHex(call.color),
        value: call.amount,
        intentHash: 'ab'.repeat(32),
        outputNo: 0,
      };
    } else if (call.circuit === 'withdraw_shielded') {
      if (!chain.live.has(id(call.coin))) return ['partly-failed', []];
      chain.live.delete(id(call.coin));
      events.push(spentEvent(call.coin));
      const left = call.coin.value - call.amount;
      if (left > 0n) {
        events.push(create({ ...CHANGE, value: left }));
        chain.changes++;
      }
    } else throw new Error('A payment makes no grant call.');
    chain.authNonce++;
    return ['succeeded', events];
  };

  let paid = 0;
  let gave:
    | { owner: string; color: string; value: bigint; intentHash: string; outputNo: number }
    | undefined;
  // As core's sender: one send at a time for the account, its build included.
  let queue: Promise<unknown> = Promise.resolve();
  const sender: Sender = {
    send(make, options) {
      const next = queue.then(() => sendOne(make, options));
      queue = next.catch(() => undefined);
      return next;
    },
    final: () => Promise.reject(new Error('not used')),
  };
  async function sendOne(...[make, { onSubmitted }]: Parameters<Sender['send']>) {
    const signed = (await make({})).bytes;
    const tx = (++paid).toString(16).padStart(64, '0');
    if (paid === options.refusedAt) throw nodeRefusal(['Custom error: 138']) ?? assert.fail();
    await onSubmitted?.(tx, 10_000);
    if (chain.dead || paid === options.lostAt) die();
    const call = built ?? assert.fail('no build');
    gave = undefined;
    const [result, events]: [TransactionResult, Uint8Array[]] =
      paid === options.failAt ? ['partly-failed', []] : run(call, signed);
    chain.outputs.set(tx, gave ? [gave] : []);
    const entryPoint = call.circuit === 'deposit' ? 'deposit' : `${call.circuit}_with_p256`;
    const block = addBlock('call', entryPoint, result, events);
    const status: TransactionStatus = { id: tx, level: 'final', block, result };
    chain.txs.set(tx, status);
    if (chain.txs.size === options.crashAfterLanding) die();
    if (result !== 'succeeded') throw new CallFailedError(status);
    return status;
  }

  const account = () => ({
    unshielded_balances: [[CHANGE.color, chain.unshielded]],
    enc_key: chain.encKey,
    auth_nonce: chain.authNonce,
    inbox_count: BigInt(chain.inbox.length),
    inbox: {
      member: (i: bigint) => i < BigInt(chain.inbox.length),
      lookup: (i: bigint) => chain.inbox[Number(i)] ?? new Uint8Array(192),
    },
  });

  const indexer: Pick<
    Indexer,
    'transaction' | 'latestBlockTime' | 'zswapEvents' | 'callInputs' | 'contractActions'
  > = {
    transaction: (tx: string) => Promise.resolve(chain.txs.get(tx)),
    latestBlockTime: () => Promise.resolve(chain.time),
    zswapEvents: (block: BlockRef) => {
      chain.reads.zswapEvents++;
      return Promise.resolve(chain.events.get(block.hash));
    },
    callInputs: (address: string) => {
      chain.reads.callInputs++;
      const block = blockAt(chain.indexedHeight ?? chain.actions.length);
      return Promise.resolve({
        state: { address, bytes: emptyState, block },
        ledgerParameters: new Uint8Array(),
        zswapChainState: new Uint8Array(),
        block,
      });
    },
    contractActions: (_: string, limit: number) => {
      chain.reads.contractActions++;
      const newest = chain.actions.slice().reverse();
      return Promise.resolve(newest.slice(0, Math.min(limit, options.actionCap ?? 500)));
    },
  };

  return {
    chain,
    local,
    deviceKeys,
    id,
    indexer,
    /** The account's ledger now. The fake indexer's state bytes do not carry it. */
    ledger: account,
    /** A shielded deposit: its entry, its output, and its call. */
    async deposit(coin: CoinDescription) {
      chain.inbox.push(await sealInboxEntry(chain.encKey, coin));
      addBlock('call', 'deposit_shielded', 'succeeded', [create(coin)]);
    },
    /** An entry that a depositor sealed for a coin it never sent. */
    async claim(coin: CoinDescription) {
      chain.inbox.push(await sealInboxEntry(chain.encKey, coin));
      addBlock('call', 'deposit_shielded', 'succeeded');
    },
    payments: {
      local,
      scope: { network: 'undeployed', address: ADDRESS },
      build,
      account: () => Promise.resolve(account()),
      prover: {
        prove: (tx: { bytes: Uint8Array }) =>
          Promise.resolve({ stage: 'proven' as const, bytes: tx.bytes }),
      },
      sender,
      relay: {
        deposit,
        indexer: { unshieldedOutputs: (tx: string) => Promise.resolve(chain.outputs.get(tx)) },
        platform: { deviceKeys, randomBytes: (n: number) => randomBytes(n) },
      },
      indexer,
      timeoutMs: 1_000,
      ttlMs: 600_000,
      now: () => 1_000,
    },
  };
}
