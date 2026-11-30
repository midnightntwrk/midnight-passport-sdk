import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ContractState as RuntimeState } from '@midnight-ntwrk/compact-runtime';
import {
  Event,
  ZswapChainState,
  ZswapInput,
  ZswapOffer,
  ZswapOutput,
} from '@midnightntwrk/ledger-v9';
import {
  CallFailedError,
  sealInboxEntry,
  toHex,
  type BlockRef,
  type CoinDescription,
  type ContractAction,
  type Indexer,
  type Sender,
  type TransactionResult,
  type TransactionStatus,
} from '@midnight-ntwrk/mn-passport-core';
import type { BuiltOwnerCall, OwnerCall } from '@midnight-ntwrk/mn-passport-core/chain';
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
    txs: new Map<string, TransactionStatus>(),
    /** The time of the indexer's latest block. */
    time: 1_000,
    prompts: 0,
    dead: false,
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
  // The fake sender sends the call that its build made last.
  let built: (OwnerCall & { authNonce: bigint }) | undefined;
  let writes = 0;
  const die = (): never => {
    chain.dead = true;
    throw new Crash();
  };

  const local = memoryStore(() => {
    if (chain.dead || ++writes === options.crashAtWrite) die();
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

  // Runs the call as the contract does, and gives its result and its Zswap events.
  const run = (call: OwnerCall & { authNonce: bigint }): [TransactionResult, Uint8Array[]] => {
    if (call.authNonce !== chain.authNonce) return ['failed', []];
    chain.log.push(call.circuit);
    const events: Uint8Array[] = [];
    if (call.circuit === 'append_inbox') chain.inbox.push(call.entry.slice());
    else if (call.circuit === 'withdraw_unshielded') {
      if (chain.unshielded < call.amount) return ['partly-failed', []];
      chain.unshielded -= call.amount;
    } else {
      if (!chain.live.has(id(call.coin))) return ['partly-failed', []];
      chain.live.delete(id(call.coin));
      events.push(spentEvent(call.coin));
      const left = call.coin.value - call.amount;
      if (left > 0n) {
        events.push(create({ ...CHANGE, value: left }));
        chain.changes++;
      }
    }
    chain.authNonce++;
    return ['succeeded', events];
  };

  let paid = 0;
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
    await make({});
    const tx = (++paid).toString(16).padStart(64, '0');
    await onSubmitted?.(tx, 10_000);
    if (chain.dead || paid === options.lostAt) die();
    const call = built ?? assert.fail('no build');
    const [result, events]: [TransactionResult, Uint8Array[]] =
      paid === options.failAt ? ['partly-failed', []] : run(call);
    const block = addBlock('call', `${call.circuit}_with_p256`, result, events);
    const status: TransactionStatus = { id: tx, level: 'final', block, result };
    chain.txs.set(tx, status);
    if (chain.txs.size === options.crashAfterLanding) die();
    if (result !== 'succeeded') throw new CallFailedError(status);
    return status;
  }

  const account = () => ({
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
      indexer,
      timeoutMs: 1_000,
      ttlMs: 600_000,
      now: () => 1_000,
    },
  };
}
