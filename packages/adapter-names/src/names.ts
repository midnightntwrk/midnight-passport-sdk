import {
  InvalidNameError,
  NameNotRegisteredError,
  NameRefusedError,
  NamesUnreachableError,
  TimeoutError,
  checkTimerMs,
  isNameLabel,
  openCall,
  untilEnded,
  type CallOptions,
  type ContractAddress,
  type Names,
} from '@midnight-ntwrk/mn-passport-core';
import type { Result } from '@midnames/sdk';
import { readError } from './errors.js';
import type { NameSdk, Provider } from './sdk.js';

export interface NamesOptions {
  readonly networkId: string;
  readonly indexerUrl: string;
  readonly indexerWsUrl: string;
  /** Hex. */
  readonly rootResolver: string;
  /** The name that registrations go under, for example `passport.night`. */
  readonly parent: string;
  /** The deadline of each read. Default: 30,000. */
  readonly readTimeoutMs?: number;
}

const DEFAULT_READ_TIMEOUT_MS = 30_000;
const HEX32 = /^[0-9a-f]{64}$/;

export function createNamesWith(load: () => Promise<NameSdk>, options: NamesOptions): Names {
  const timeoutMs = checkTimerMs('readTimeoutMs', options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
  if (!HEX32.test(options.rootResolver))
    throw new TypeError('rootResolver must be 64 lowercase hex characters.');
  let loaded: Promise<NameSdk> | undefined;
  const loadSdk = (): Promise<NameSdk> => (loaded ??= load());
  let providerLoad: Promise<Provider> | undefined;
  const loadProvider = (): Promise<Provider> =>
    (providerLoad ??= loadSdk().then((s) =>
      s.createDefaultProvider({
        indexerUrl: options.indexerUrl,
        indexerWsUrl: options.indexerWsUrl,
        networkId: options.networkId,
      }),
    ));
  // Every level is checked, from the configured root, with no global state of the name SDK.
  const readAt = (provider: Provider) => ({
    provider,
    networkId: options.networkId,
    rootResolver: options.rootResolver,
  });

  /** Runs one name SDK read under the deadline, and maps its failure. */
  async function read<A>(
    fullName: string,
    run: (s: NameSdk) => Promise<Result<A>>,
    callOptions?: CallOptions,
  ): Promise<A> {
    // The name SDK takes no signal, so a late read keeps running after the call rejects.
    const call = openCall(callOptions?.signal, timeoutMs);
    try {
      return await untilEnded(call, async () => {
        const s = await loadSdk();
        let result: Result<A>;
        try {
          result = await run(s);
        } catch (error) {
          throw readError(error, fullName);
        }
        if (!result.success) throw readError(result.error, fullName);
        return result.data;
      });
    } catch (error) {
      if (call.ended() instanceof TimeoutError) throw new NamesUnreachableError();
      throw error;
    } finally {
      call.close();
    }
  }

  const parent = options.parent;

  const fullName = (label: string): string => {
    if (!isNameLabel(label)) throw new InvalidNameError();
    return `${label}.${parent}`;
  };

  const resolve = async (name: string, callOptions?: CallOptions): Promise<ContractAddress> => {
    const provider = await loadProvider();
    const target = await read(name, (s) => s.resolveDomain(name, readAt(provider)), callOptions);
    if (target.type !== 'contract') throw new NameRefusedError('not-a-contract');
    return target.address;
  };

  const namesOf = async (
    account: ContractAddress,
    callOptions?: CallOptions,
  ): Promise<readonly string[]> => {
    const s = await loadSdk();
    const provider = await loadProvider();
    const at = await read(
      parent,
      () => s.getResolverAddress(parent, readAt(provider)),
      callOptions,
    );
    const ledger = await read(parent, () => s.getContractLedger(provider, at), callOptions);
    const key = s.ownerToEither(s.contractOwner(account), options.networkId);
    if (!ledger.domains_owned.member(key)) return [];
    const owned = [...ledger.domains_owned.lookup(key)].map((k) => `${s.keyToDomain(k)}.${parent}`);
    const found: string[] = [];
    for (const name of owned) {
      try {
        if ((await resolve(name, callOptions)) === account) found.push(name);
      } catch (error) {
        // A name that moved or fails its checks is not the account's name.
        if (error instanceof NameNotRegisteredError || error instanceof NameRefusedError) continue;
        throw error;
      }
    }
    return found;
  };

  return { fullName, resolve, namesOf };
}
