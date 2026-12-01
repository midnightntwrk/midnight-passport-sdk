import {
  CancelledError,
  InvalidNameError,
  NameClosedError,
  NameNotRegisteredError,
  NameRefusedError,
  NameTakenError,
  NamesUnreachableError,
  NodeRefusedError,
  PaymentExpiredError,
  checkTimerMs,
  isNameLabel,
  sleep,
  type AbortSignalLike,
  type CallOptions,
  type ContractAddress,
  type NameAvailability,
  type NameRegistered,
  type Names,
  type RegisterNameOptions,
} from '@midnight-ntwrk/mn-passport-core';
import type { Result } from '@midnames/sdk';
import { codeOf, readError, writeError } from './errors.js';
import { writeProviders, type WriteSeams } from './providers.js';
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
  /** Needed only by `register`. */
  readonly write?: NamesWriteOptions;
}

export interface NamesWriteOptions extends WriteSeams {
  /**
   * The sponsor's unshielded address, bech32m or hex. It must not own the parent, or the name SDK
   * takes the signed route.
   */
  readonly sponsorAddress: string;
  /** Gets the sales under each new name. Only the account can change it later. */
  readonly payout: string;
  /** How long a proof stays valid. Default: 600. */
  readonly ttlSeconds?: number;
  /** Default: the ttl. */
  readonly submitTimeoutMs?: number;
}

const DEFAULT_READ_TIMEOUT_MS = 30_000;
const DEFAULT_TTL_SECONDS = 600;
const POLL_MS = 5_000;
const HEX32 = /^[0-9a-f]{64}$/;

// The package compiles with no platform types. Every supported runtime has these timers.
const timers = globalThis as typeof globalThis & {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

// The name SDK takes no signal, so a late read keeps running after the call rejects.
function deadline<A>(
  work: Promise<A>,
  ms: number,
  signal: AbortSignalLike | undefined,
): Promise<A> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CancelledError('caller'));
      return;
    }
    const end = (): void => {
      timers.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      end();
      reject(new CancelledError('caller'));
    };
    const timer = timers.setTimeout(() => {
      end();
      reject(new NamesUnreachableError());
    }, ms);
    signal?.addEventListener('abort', onAbort);
    work.then(
      (value) => {
        end();
        resolve(value);
      },
      (error: unknown) => {
        end();
        reject(error);
      },
    );
  });
}

export interface NamesCore {
  readonly options: NamesOptions;
  readonly sdk: () => Promise<NameSdk>;
  readonly provider: () => Promise<Provider>;
  /** Runs one name SDK read under the deadline, and maps its failure. */
  read<A>(
    fullName: string,
    run: (sdk: NameSdk) => Promise<Result<A>>,
    options?: CallOptions,
  ): Promise<A>;
}

export function namesCore(load: () => Promise<NameSdk>, options: NamesOptions): NamesCore {
  const timeoutMs = checkTimerMs('readTimeoutMs', options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
  if (!HEX32.test(options.rootResolver))
    throw new TypeError('rootResolver must be 64 lowercase hex characters.');
  let loaded: Promise<NameSdk> | undefined;
  const sdk = (): Promise<NameSdk> => (loaded ??= load());
  let provider: Promise<Provider> | undefined;
  async function read<A>(
    fullName: string,
    run: (s: NameSdk) => Promise<Result<A>>,
    callOptions?: CallOptions,
  ): Promise<A> {
    const work = (async () => {
      const s = await sdk();
      let result: Result<A>;
      try {
        result = await run(s);
      } catch (error) {
        throw readError(error, fullName);
      }
      if (!result.success) throw readError(result.error, fullName);
      return result.data;
    })();
    return deadline(work, timeoutMs, callOptions?.signal);
  }
  const core: NamesCore = {
    options,
    sdk,
    provider: () =>
      (provider ??= sdk().then((s) =>
        s.createDefaultProvider({
          indexerUrl: options.indexerUrl,
          indexerWsUrl: options.indexerWsUrl,
          networkId: options.networkId,
        }),
      )),
    read,
  };
  return core;
}

/** Reads with every level checked, from the configured root, with no global state of the name SDK. */
export function readOptions(
  core: NamesCore,
  provider: Provider,
): { provider: Provider; networkId: string; rootResolver: string } {
  return { provider, networkId: core.options.networkId, rootResolver: core.options.rootResolver };
}

export function createNamesWith(load: () => Promise<NameSdk>, options: NamesOptions): Names {
  const core = namesCore(load, options);
  const parent = options.parent;

  const fullName = (label: string): string => {
    if (!isNameLabel(label)) throw new InvalidNameError();
    return `${label}.${parent}`;
  };

  const resolve = async (name: string, callOptions?: CallOptions): Promise<ContractAddress> => {
    const provider = await core.provider();
    const target = await core.read(
      name,
      (s) => s.resolveDomain(name, readOptions(core, provider)),
      callOptions,
    );
    if (target.type !== 'contract') throw new NameRefusedError('not-a-contract');
    return target.address;
  };

  const namesOf = async (
    account: ContractAddress,
    callOptions?: CallOptions,
  ): Promise<readonly string[]> => {
    const s = await core.sdk();
    const provider = await core.provider();
    const at = await core.read(
      parent,
      () => s.getResolverAddress(parent, readOptions(core, provider)),
      callOptions,
    );
    const ledger = await core.read(parent, () => s.getContractLedger(provider, at), callOptions);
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

  const check = async (label: string, callOptions?: CallOptions): Promise<NameAvailability> => {
    const name = fullName(label);
    const provider = await core.provider();
    const quote = await core.read(
      name,
      (s) => s.getRegistrationQuote(name, readOptions(core, provider)),
      callOptions,
    );
    return { available: quote.available, free: quote.free };
  };

  // A name that the account owns and that points to it is done. Anything else is taken.
  const owned = async (
    name: string,
    account: ContractAddress,
    callOptions?: CallOptions,
  ): Promise<boolean> => {
    const provider = await core.provider();
    let owner;
    try {
      ({ owner } = await core.read(
        name,
        (s) => s.getDomainInfo(name, readOptions(core, provider)),
        callOptions,
      ));
    } catch (error) {
      if (error instanceof NameNotRegisteredError) return false;
      throw error;
    }
    if (
      owner.kind === 'contract' &&
      owner.address.toLowerCase() === account &&
      (await resolve(name, callOptions)) === account
    )
      return true;
    throw new NameTakenError(name);
  };

  const register = async (
    label: string,
    account: ContractAddress,
    callOptions: RegisterNameOptions = {},
  ): Promise<NameRegistered> => {
    const write = options.write;
    if (write === undefined) throw new TypeError('createNames needs `write` to register a name.');
    const name = fullName(label);
    if (!HEX32.test(account)) throw new TypeError('account must be 64 lowercase hex characters.');
    const { onProgress } = callOptions;
    const done = (transactionId: string | undefined): NameRegistered => {
      onProgress?.('done');
      return { fullName: name, transactionId };
    };
    onProgress?.('quoting');
    if (await owned(name, account, callOptions)) return done(undefined);
    const quote = await core.read(
      name,
      async (s) => s.getRegistrationQuote(name, readOptions(core, await core.provider())),
      callOptions,
    );
    if (!quote.available) {
      if (await owned(name, account, callOptions)) return done(undefined);
      throw new NameTakenError(name);
    }
    if (!quote.purchasable) throw new NameClosedError('closed');
    if (!quote.free) throw new NameClosedError('not-free');

    // Until the proof expires, a lost submit can still land, and a retry would pay twice.
    const lands = async (until: number): Promise<boolean> => {
      for (;;) {
        try {
          if (await owned(name, account, callOptions)) return true;
        } catch (error) {
          if (!(error instanceof NamesUnreachableError)) throw error;
        }
        const left = until - Date.now();
        if (left <= 0) return false;
        await sleep(Math.min(POLL_MS, left), callOptions.signal);
      }
    };

    onProgress?.('registering');
    const s = await core.sdk();
    const ttlSeconds = write.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const { providers, kept, sent } = await writeProviders(write, {
      provider: await core.provider(),
      networkId: options.networkId,
      ttlSeconds,
      submitTimeoutMs: write.submitTimeoutMs ?? ttlSeconds * 1000,
      signal: callOptions.signal,
    });
    let result;
    try {
      result = await s.registerDomain(
        name,
        { owner: s.contractOwner(account), payout: write.payout },
        providers,
        { walletAddress: write.sponsorAddress, rootResolver: options.rootResolver },
      );
    } catch (error) {
      result = { success: false as const, error };
    }
    if (!result.success) {
      const seam = kept();
      if (seam !== undefined) {
        const lost = sent();
        const cannotLand =
          seam.error instanceof NodeRefusedError || seam.error instanceof PaymentExpiredError;
        if (lost !== undefined && !cannotLand && (await lands(lost.at + ttlSeconds * 1000)))
          return done(lost.id);
        throw seam.error;
      }
      if (codeOf(result.error) === 'DOMAIN_ALREADY_REGISTERED') {
        if (await owned(name, account, callOptions)) return done(undefined);
        throw new NameTakenError(name);
      }
      throw writeError(result.error, name, parent);
    }
    if ((result.data.paid?.amount ?? 0n) !== 0n) throw new NameClosedError('not-free');
    if ((await resolve(name, callOptions)) !== account) throw new NameRefusedError('resolver');
    return done(result.data.transactionId);
  };

  return { fullName, resolve, namesOf, check, register };
}
