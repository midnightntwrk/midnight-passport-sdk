import {
  decodeUtf8,
  type AbortSignalLike,
  type Broadcast,
  type Fees,
  type PaidTransaction,
  type Prover,
  type TransactionId,
} from '@midnight-ntwrk/mn-passport-core';
import type { NameserviceProviders } from '@midnames/sdk';
import type { Provider } from './sdk.js';

export interface WriteSeams {
  /** Its service must hold the resolver's prover keys. */
  readonly prover: Prover;
  readonly fees: Fees;
  readonly broadcast: Broadcast;
  /** Reads a file of the name SDK's `dist/managed`, for example `keys/register_paid.verifier`. */
  readonly read: (path: string) => Promise<Uint8Array>;
}

export interface WriteProviders {
  readonly providers: NameserviceProviders;
  /** The first error of a seam. The name SDK keeps only its text. */
  kept(): { readonly error: unknown } | undefined;
  /** Set when the submit starts. `at` is in epoch milliseconds. */
  sent(): { readonly id: TransactionId; readonly at: number } | undefined;
}

// The registration spends no shielded coin, so no wallet key goes into it.
const NO_KEY = '00'.repeat(32);

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** One set per registration: the submit needs the payment that the balance step made. */
export async function writeProviders(
  seams: WriteSeams,
  context: {
    readonly provider: Provider;
    readonly networkId: string;
    readonly ttlSeconds: number;
    readonly submitTimeoutMs: number;
    readonly signal: AbortSignalLike | undefined;
  },
): Promise<WriteProviders> {
  const types = await import('@midnightntwrk/midnight-js-types');
  const { signal } = context;
  const callOptions = signal ? { signal } : {};
  let kept: { readonly error: unknown } | undefined;
  const keep = async <A>(work: () => Promise<A>): Promise<A> => {
    try {
      return await work();
    } catch (error) {
      kept ??= { error };
      throw error;
    }
  };
  let paid: PaidTransaction | undefined;
  let sent: { readonly id: TransactionId; readonly at: number } | undefined;

  class ManagedKeys extends types.ZKConfigProvider<string> {
    override async getVerifierKey(circuit: string) {
      return types.createVerifierKey(await seams.read(`keys/${circuit}.verifier`));
    }
    override async getProverKey(circuit: string) {
      return types.createProverKey(await seams.read(`keys/${circuit}.prover`));
    }
    override async getZKIR(circuit: string) {
      return types.createZKIR(await seams.read(`zkir/${circuit}.bzkir`));
    }
    override async getArtifactRuntimeVersion(): Promise<string> {
      const info: unknown = JSON.parse(decodeUtf8(await seams.read('compiler/contract-info.json')));
      const version =
        typeof info === 'object' && info !== null && 'runtime-version' in info
          ? info['runtime-version']
          : undefined;
      if (typeof version !== 'string')
        throw new TypeError('contract-info.json has no runtime-version.');
      return version;
    }
  }

  const providers: NameserviceProviders = {
    publicDataProvider: context.provider,
    zkConfigProvider: new ManagedKeys(),
    proofProvider: types.createProofProviderFromHandlers({
      v8: undefined,
      v9: (tx) =>
        keep(async () => {
          const proven = await seams.prover.prove(
            { stage: 'unproven', bytes: tx.serialize() },
            ['register_paid'],
            callOptions,
          );
          return proven.bytes;
        }),
    }),
    walletProvider: types.createWalletProviderFromHandlers({
      v8: undefined,
      v9: (tx) =>
        keep(async () => {
          paid = await seams.fees.pay({ stage: 'proven', bytes: tx.serialize() }, callOptions);
          return paid.bytes;
        }),
      getCoinPublicKey: () => NO_KEY,
      getEncryptionPublicKey: () => NO_KEY,
    }),
    midnightProvider: types.createMidnightProviderFromHandlers({
      v8: undefined,
      v9: (tx) =>
        keep(async () => {
          if (paid === undefined || !same(tx.serialize(), paid.bytes)) {
            throw new TypeError('The submit is not the transaction that the sponsor paid.');
          }
          sent = { id: paid.id, at: Date.now() };
          await seams.broadcast.submit(paid, {
            until: 'final',
            timeoutMs: context.submitTimeoutMs,
            ...callOptions,
          });
          return paid.id;
        }),
    }),
    config: { networkId: context.networkId, ttlSeconds: context.ttlSeconds },
  };
  return { providers, kept: () => kept, sent: () => sent };
}
