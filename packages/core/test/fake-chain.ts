import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  CallFailedError,
  encodePaymentAddress,
  toHex,
  type CoinDescription,
  type Sender,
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
  mtIndex: string;
  events: string[];
};
const hex = (text: string) => new Uint8Array(Buffer.from(text, 'hex'));
export const ADDRESS = fixture.address;
/** The account that a relayed payment pays. */
export const PAYEE = 'be'.repeat(32);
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
  /** Each deposit into this account fails at `final`, and the wallet keeps its coin. */
  failDepositTo?: 'payee' | 'payer';
  /** The payee address holds no account, so its deposit does not build. */
  payeeMissing?: boolean;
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
    prompts: 0,
    dead: false,
    /** Change coins that a spend made. */
    changes: 0,
    /** The circuit of each transaction that ran. */
    log: [] as string[],
  };
  const id = (coin: CoinDescription) => `${toHex(coin.nonce)}:${String(coin.value)}`;
  // The fake sender sends the call or the deposit that its build made last.
  type Built =
    | (OwnerCall & { authNonce: bigint })
    | { circuit: 'deposit'; to: string; amount: bigint; wallet: string | undefined };
  let built: Built | undefined;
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
      block: { height: 0, hash: '' },
    };
  };

  // Runs the call as the contract does, and gives its result.
  const run = (call: Built, signed: Uint8Array) => {
    if (call.circuit === 'deposit') {
      if (options.failDepositTo === (call.to === PAYEE ? 'payee' : 'payer')) return 'partly-failed';
      // The wallet that signed the input is the one whose coin it spends.
      const tx = L.Transaction.deserialize('signature', 'proof', 'pre-binding', signed);
      const input = [...(tx.intents?.values() ?? [])][0]?.fallibleUnshieldedOffer?.inputs[0];
      const wallet =
        input &&
        encodePaymentAddress(
          { kind: 'unshielded', address: Buffer.from(L.addressFromKey(input.owner), 'hex') },
          'undeployed',
        );
      if (wallet === undefined || chain.wallets.get(wallet) !== call.amount) return 'failed';
      chain.wallets.set(wallet, 0n);
      chain.log.push(call.to === PAYEE ? 'deposit' : 'return');
      if (call.to === PAYEE) chain.payee += call.amount;
      else chain.unshielded += call.amount;
      return 'succeeded';
    }
    if (call.authNonce !== chain.authNonce) return 'failed';
    chain.log.push(call.circuit);
    if (call.circuit === 'append_inbox') chain.inbox.push(call.entry.slice());
    else if (call.circuit === 'withdraw_unshielded') {
      if (chain.unshielded < call.amount) return 'partly-failed';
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
  let gave:
    | { owner: string; color: string; value: bigint; intentHash: string; outputNo: number }
    | undefined;
  const sender: Sender = {
    async send(make, { onSubmitted }) {
      const signed = (await make({})).bytes;
      const tx = (++paid).toString(16).padStart(64, '0');
      await onSubmitted?.(tx, 10_000);
      if (chain.dead || paid === options.lostAt) die();
      const call = built ?? assert.fail('no build');
      const height = chain.txs.size + 1;
      const hash = height.toString(16).padStart(64, '0');
      gave = undefined;
      const result = paid === options.failAt ? 'partly-failed' : run(call, signed);
      chain.outputs.set(tx, gave ? [gave] : []);
      const status: TransactionStatus = { id: tx, level: 'final', block: { height, hash }, result };
      chain.txs.set(tx, status);
      if (chain.txs.size === options.crashAfterLanding) die();
      if (result !== 'succeeded') throw new CallFailedError(status);
      return status;
    },
    final: () => Promise.reject(new Error('not used')),
  };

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
      relay: {
        deposit,
        indexer: { unshieldedOutputs: (tx: string) => Promise.resolve(chain.outputs.get(tx)) },
      },
      indexer: {
        transaction: (tx: string) => Promise.resolve(chain.txs.get(tx)),
        // Only a spend with change reads them, and its change is the fixture's coin.
        zswapEvents: () => Promise.resolve(EVENTS),
      },
      timeoutMs: 1_000,
      ttlMs: 600_000,
      now: () => 1_000,
    },
  };
}
