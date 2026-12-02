import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  CallFailedError,
  toHex,
  type CoinDescription,
  type Sender,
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
  mtIndex: string;
  events: string[];
};
const hex = (text: string) => new Uint8Array(Buffer.from(text, 'hex'));
export const ADDRESS = fixture.address;
/** The change coin that the fixture block makes, at `CHANGE_INDEX`. */
export const CHANGE: CoinDescription = {
  nonce: hex(fixture.coin.nonce),
  color: hex(fixture.coin.color),
  value: BigInt(fixture.coin.value),
};
const CHANGE_INDEX = BigInt(fixture.mtIndex);
const EVENTS = fixture.events.map(hex);

export interface FakeChainOptions {
  /** The n-th local write of any key, from 1, crashes the process. */
  crashAtWrite?: number;
  /** The n-th transaction, from 1, lands and then the process crashes. */
  crashAfterLanding?: number;
  /** The n-th transaction meets a competing state change and fails at `final`, fee charged. */
  failAt?: number;
  /** The n-th transaction is submitted, then the process crashes, and it never lands. */
  lostAt?: number;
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
  };
  const id = (coin: CoinDescription) => `${toHex(coin.nonce)}:${String(coin.value)}`;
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

  // Runs the call as the contract does, and gives its result.
  const run = (call: OwnerCall & { authNonce: bigint }) => {
    if (call.authNonce !== chain.authNonce) return 'failed';
    chain.log.push(call.circuit);
    if (call.circuit === 'append_inbox') chain.inbox.push(call.entry.slice());
    else if (call.circuit === 'withdraw_unshielded') {
      if (chain.unshielded < call.amount) return 'partly-failed';
      chain.unshielded -= call.amount;
    } else {
      if (!chain.live.has(id(call.coin))) return 'partly-failed';
      chain.live.delete(id(call.coin));
      const left = call.coin.value - call.amount;
      if (left > 0n) {
        chain.live.set(id({ ...CHANGE, value: left }), CHANGE_INDEX);
        chain.changes++;
      }
    }
    chain.authNonce++;
    return 'succeeded';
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
    const height = chain.txs.size + 1;
    const hash = height.toString(16).padStart(64, '0');
    const result = paid === options.failAt ? 'partly-failed' : run(call);
    const status: TransactionStatus = { id: tx, level: 'final', block: { height, hash }, result };
    chain.txs.set(tx, status);
    if (chain.txs.size === options.crashAfterLanding) die();
    if (result !== 'succeeded') throw new CallFailedError(status);
    return status;
  }

  return {
    chain,
    local,
    id,
    payments: {
      local,
      scope: { network: 'undeployed', address: ADDRESS },
      build,
      account: () =>
        Promise.resolve({
          enc_key: chain.encKey,
          auth_nonce: chain.authNonce,
          inbox_count: BigInt(chain.inbox.length),
          inbox: {
            member: (i: bigint) => i < BigInt(chain.inbox.length),
            lookup: (i: bigint) => chain.inbox[Number(i)] ?? new Uint8Array(192),
          },
        }),
      prover: {
        prove: (tx: { bytes: Uint8Array }) =>
          Promise.resolve({ stage: 'proven' as const, bytes: tx.bytes }),
      },
      sender,
      indexer: {
        transaction: (tx: string) => Promise.resolve(chain.txs.get(tx)),
        latestBlockTime: () => Promise.resolve(chain.time),
        // Only a spend with change reads them, and its change is the fixture's coin.
        zswapEvents: () => Promise.resolve(EVENTS),
      },
      timeoutMs: 1_000,
      ttlMs: 600_000,
      now: () => 1_000,
    },
  };
}
