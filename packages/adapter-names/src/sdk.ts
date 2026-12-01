import type * as midnames from '@midnames/sdk';

type Result<A> = midnames.Result<A>;
type Provider = ReturnType<typeof midnames.createDefaultProvider>;

/** The part of the name SDK that the adapter calls. The module satisfies it. */
export interface NameSdk {
  createDefaultProvider(config: {
    indexerUrl: string;
    indexerWsUrl: string;
    networkId: string;
  }): Provider;
  resolveDomain(
    domain: string,
    options: midnames.ReadOptions,
  ): Promise<Result<midnames.DomainTarget>>;
  getResolverAddress(domain: string, options: midnames.ReadOptions): Promise<Result<string>>;
  getContractLedger(
    provider: Provider,
    address: string,
  ): Promise<Result<Pick<midnames.Ledger, 'domains_owned'>>>;
  getDomainInfo(
    fullDomain: string,
    options: midnames.ReadOptions,
  ): Promise<Result<Pick<midnames.DomainInfo, 'owner'>>>;
  getRegistrationQuote(
    fullDomain: string,
    options: midnames.ReadOptions,
  ): Promise<Result<Pick<midnames.RegistrationQuote, 'available' | 'free' | 'purchasable'>>>;
  registerDomain(
    fullDomain: string,
    params: midnames.ResolverParams,
    providers: midnames.NameserviceProviders,
    options: midnames.OperationOptions,
  ): Promise<Result<Pick<midnames.RegisterDomainResult, 'transactionId' | 'paid'>>>;
  contractOwner(address: string): midnames.Owner;
  ownerToEither(owner: midnames.Owner, networkId: string): midnames.OwnerEither;
  keyToDomain(key: Uint8Array): string;
}

export type { Provider };
