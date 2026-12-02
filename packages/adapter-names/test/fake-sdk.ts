import * as midnames from '@midnames/sdk';
import type { NameSdk } from '../dist/sdk.js';

export const ROOT = 'aa'.repeat(32);
export const PARENT_RESOLVER = 'bb'.repeat(32);
export const ACCOUNT = 'ac'.repeat(32);
export const OTHER = 'ff'.repeat(32);
export const SPONSOR = 'cd'.repeat(32);
export const PAYOUT = 'ef'.repeat(32);
export const OPTIONS = {
  networkId: 'undeployed',
  indexerUrl: 'https://indexer.invalid/api',
  indexerWsUrl: 'wss://indexer.invalid/api/ws',
  rootResolver: ROOT,
  parent: 'passport.night',
};

export interface FakeName {
  owner: midnames.Owner;
  target: midnames.DomainTarget;
}

export const accountName = (address = ACCOUNT): FakeName => ({
  owner: { kind: 'contract', address },
  target: { type: 'contract', address },
});

type Register = (
  name: string,
  params: midnames.ResolverParams,
  providers: midnames.NameserviceProviders,
  options: midnames.OperationOptions,
) => Promise<midnames.Result<Pick<midnames.RegisterDomainResult, 'transactionId' | 'paid'>>>;

/** The name SDK at its boundary: an in-memory tree under one parent. */
export interface FakeSdk {
  readonly sdk: NameSdk;
  readonly names: Map<string, FakeName>;
  quote: { available?: boolean; free: boolean; purchasable: boolean };
  /** Every read fails with it. */
  fail: midnames.MidnamesError | undefined;
  /** Every read waits for good. */
  hang: boolean;
  register: Register;
  readonly reads: midnames.ReadOptions[];
  readonly registers: Parameters<Register>[];
}

const provider = midnames.createDefaultProvider({
  indexerUrl: OPTIONS.indexerUrl,
  indexerWsUrl: OPTIONS.indexerWsUrl,
  networkId: OPTIONS.networkId,
});

export function fakeSdk(): FakeSdk {
  const fake: FakeSdk = {
    names: new Map(),
    quote: { free: true, purchasable: true },
    fail: undefined,
    hang: false,
    register: async (name, params) => {
      const owner = params.owner ?? midnames.contractOwner(SPONSOR);
      fake.names.set(name, {
        owner,
        target: params.target ?? { type: 'contract', address: owner.address },
      });
      return midnames.success({
        transactionId: '00'.repeat(33),
        paid: { coinColor: new Uint8Array(32), amount: 0n },
      });
    },
    reads: [],
    registers: [],
    sdk: {
      createDefaultProvider: () => provider,
      resolveDomain: (name, options) =>
        read(options, () => {
          const found = fake.names.get(name);
          return found ? midnames.success(found.target) : notFound(name);
        }),
      getResolverAddress: (_name, options) =>
        read(options, () => midnames.success(PARENT_RESOLVER)),
      getContractLedger: async () => {
        if (fake.fail) return midnames.failure(fake.fail);
        const owners = new Map<string, Uint8Array[]>();
        for (const [name, { owner }] of fake.names) {
          if (owner.kind !== 'contract') continue;
          const label = name.split('.')[0] ?? '';
          owners.set(owner.address, [
            ...(owners.get(owner.address) ?? []),
            midnames.domainToKey(label).key,
          ]);
        }
        const keyOf = (either: { left: { bytes: Uint8Array } }) =>
          Buffer.from(either.left.bytes).toString('hex');
        return midnames.success({
          domains_owned: {
            isEmpty: () => owners.size === 0,
            size: () => BigInt(owners.size),
            member: (either) => either.is_left && owners.has(keyOf(either)),
            lookup: (either) => {
              const keys = owners.get(keyOf(either)) ?? [];
              return {
                isEmpty: () => keys.length === 0,
                size: () => BigInt(keys.length),
                member: (key) => keys.some((k) => Buffer.from(k).equals(Buffer.from(key))),
                [Symbol.iterator]: () => keys[Symbol.iterator](),
              };
            },
          },
        });
      },
      getDomainInfo: (name, options) =>
        read(options, () => {
          const found = fake.names.get(name);
          return found ? midnames.success({ owner: found.owner }) : notFound(name);
        }),
      getRegistrationQuote: (name, options) =>
        read(options, () => midnames.success({ available: !fake.names.has(name), ...fake.quote })),
      registerDomain: async (...args) => {
        fake.registers.push(args);
        return fake.register(...args);
      },
      contractOwner: midnames.contractOwner,
      ownerToEither: midnames.ownerToEither,
      keyToDomain: midnames.keyToDomain,
    },
  };
  const notFound = (name: string) => midnames.failure(new midnames.DomainNotFoundError(name));
  async function read<A>(
    options: midnames.ReadOptions,
    answer: () => midnames.Result<A>,
  ): Promise<midnames.Result<A>> {
    fake.reads.push(options);
    if (fake.hang) return new Promise(() => undefined);
    if (fake.fail) return midnames.failure(fake.fail);
    return answer();
  }
  return fake;
}
