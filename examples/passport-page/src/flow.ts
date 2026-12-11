import type { AccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import {
  ProverConsentDeclinedError,
  fromHex,
  withProverConsent,
  type ConsentAnswer,
  type DeviceKeys,
  type Indexer,
  type Platform,
  type Prover,
  type ProverDisclosure,
  type Sender,
  type WebAuthn,
} from '@midnight-ntwrk/mn-passport-core';
import {
  accountConsentRecord,
  assertNoAccount,
  AccountExistsError,
  discardPendingPasskey,
  Kernel,
  loadRecord,
  lookupAccount,
  openSignedBirth,
  prepareSignedBirth,
  registerPasskey,
  runBirth,
  signedActivationCall,
  type AccLookupModule,
  type AccSignedBirthModule,
  type AccountLookup,
  type ActivationOptions,
  type AuthorityKey,
  type BirthPlan,
  type BootstrapNetwork,
  type DeployProgress,
  type Ledger,
  type LookupOptions,
  type RegisterOptions,
  type RunOptions,
  type SignedActivationOptions,
  type SignedBirth,
  type SignedBirthRecord,
} from '@midnight-ntwrk/mn-passport-owner';

export type Step = 'deploy' | 'passkey' | 'activate' | 'updates';

/** One line per finished step. `seconds` leaves out the wait for the tap. */
export interface StepLine {
  readonly step: Step;
  readonly prompts: number;
  readonly seconds: number;
}

export interface AccBuild {
  readonly artifact: AccArtifact;
  readonly Contract: ActivationOptions['contract'];
  readonly birth: AccSignedBirthModule;
  readonly lookup: AccLookupModule;
  readonly activation: SignedActivationOptions['circuits'];
  readonly readFor: LookupOptions['readFor'];
  readonly plan: BirthPlan;
  readonly verifierKey: (circuit: string) => Promise<Uint8Array>;
}

export interface FlowOptions {
  readonly platform: Platform & { readonly webauthn: WebAuthn; readonly deviceKeys: DeviceKeys };
  readonly ledger: Ledger;
  /** Called only once an account exists or the person accepted the disclosure. */
  readonly acc: () => Promise<AccBuild>;
  readonly indexer: Indexer;
  readonly sender: Sender;
  readonly prover: Prover;
  readonly networkId: string;
  readonly network: BootstrapNetwork;
  /** For a local chain, such as `undeployed`. */
  readonly allowUnregistered?: boolean;
  readonly site: Omit<RegisterOptions['site'], 'platform'>;
  readonly disclosure: ProverDisclosure;
  readonly ask: (disclosure: ProverDisclosure) => Promise<ConsentAnswer>;
  /** Resolves on a press. A laptop passkey prompts only inside a user gesture. */
  readonly tap: (step: 'passkey' | 'activate') => Promise<void>;
  readonly onLine?: (line: StepLine) => void;
  readonly onProgress?: (progress: DeployProgress) => void;
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface Flow {
  /** `none` reads no ACC build. */
  start(): Promise<AccountLookup>;
  /** From `none`. Asks for consent before any key, store write, or prompt. */
  create(): Promise<void>;
  /** Resumes deployment, registration or activation with the saved keys. */
  resume(found: AccountLookup & { readonly state: 'deploying' }): Promise<void>;
  /**
   * Clears the store and the device key of the known record. The passkey stays. Rejects with
   * `RangeError` while a run is open.
   */
  wipe(): Promise<void>;
  /**
   * After a resume could not find the pending passkey, lets the next resume create a new one. Ask
   * the person first: the passkey of the stopped run stays unusable. Rejects while a run is open.
   */
  discard(found: AccountLookup & { readonly state: 'deploying' }): Promise<void>;
  /** Each WebAuthn create and get, from the page load. */
  prompts(): number;
}

export interface StepTimer {
  begin(step: Step): void;
  onProgress(progress: DeployProgress): void;
}

/** One line per step, from the run's progress and the taps. */
export function stepTimer(
  clock: { readonly now: () => number; readonly prompts: () => number },
  onLine?: (line: StepLine) => void,
): StepTimer {
  const { now, prompts } = clock;
  let open: { step: Step; at: number; prompts: number } | undefined;
  let waves = 0;
  const end = (): void => {
    if (open === undefined) return;
    const { step, at } = open;
    onLine?.({ step, prompts: prompts() - open.prompts, seconds: (now() - at) / 1000 });
    open = undefined;
  };
  const begin = (step: Step): void => {
    end();
    open = { step, at: now(), prompts: prompts() };
  };
  const onProgress = (progress: DeployProgress): void => {
    const { kind } = progress;
    // The activation proof reports inside the open step.
    if (kind === 'proving' || kind === 'proved' || kind === 'submitted') return;
    if (kind === 'planned') {
      waves = progress.waves;
      begin('deploy');
    } else if (kind === 'activated' && waves > 1) {
      // The run reports an update wave only after its send, so the line opens before the first.
      begin('updates');
    } else if (kind === 'registered' || kind === 'activated' || kind === 'done') {
      end();
    } else if (progress.n === 1) {
      // A deploy found on chain took no time of this run.
      if (open?.step === 'deploy' && kind === 'skipped') open = undefined;
      else if (open?.step === 'deploy') end();
    } else if (open === undefined) {
      begin('updates');
    }
  };
  return { begin, onProgress };
}

export function createFlow(options: FlowOptions): Flow {
  const { platform, ledger, indexer, sender, site: page } = options;
  const { store, deviceKeys } = platform;
  const now = options.now ?? Date.now;
  let prompts = 0;
  const webauthn: WebAuthn = {
    create: (o) => (prompts++, platform.webauthn.create(o)),
    get: (o) => (prompts++, platform.webauthn.get(o)),
  };
  const site = { ...page, platform: { ...platform, webauthn } };
  let deviceKey: string | undefined;
  let runs = 0;

  const { begin, onProgress: time } = stepTimer({ now, prompts: () => prompts }, options.onLine);
  const onProgress = (progress: DeployProgress): void => {
    time(progress);
    options.onProgress?.(progress);
  };

  const run = async (
    acc: AccBuild,
    record: SignedBirthRecord,
    authority: AuthorityKey,
    temporary: SignedBirth['temporary'],
  ): Promise<void> => {
    const prover = withProverConsent({
      prover: options.prover,
      disclosure: options.disclosure,
      ask: options.ask,
      record: accountConsentRecord(store, record.address),
    });
    await runBirth(record, {
      ledger,
      store,
      sender,
      prover,
      indexer,
      authority,
      booted: (bytes) => acc.lookup.ledger(bytes).booted,
      activate: activation(acc, temporary),
      register: async (start) => {
        await options.tap('passkey');
        begin('passkey');
        return (
          await registerPasskey({
            record: start,
            circuits: acc.birth.pureCircuits,
            store,
            deviceKeys,
            site,
          })
        ).record;
      },
      deviceKeys,
      ...(platform.lock ? { lock: platform.lock } : {}),
      verifierKey: acc.verifierKey,
      timeoutMs: options.timeoutMs,
      sleep: options.sleep,
      now,
      onProgress,
    });
  };

  const activation = (
    acc: AccBuild,
    temporary: SignedBirth['temporary'],
  ): NonNullable<RunOptions['activate']> => {
    const build = signedActivationCall({
      artifact: acc.artifact,
      contract: acc.Contract,
      networkId: options.networkId,
      circuits: acc.activation,
      temporary,
      site,
    });
    let tapped = false;
    return async (record, inputs, ttlSeconds, keep) => {
      if (!tapped) {
        await options.tap('activate');
        tapped = true;
        begin('activate');
      }
      return build(record, inputs, ttlSeconds, keep);
    };
  };

  return {
    async start() {
      try {
        await assertNoAccount(store);
        return { state: 'none' };
      } catch (error) {
        if (!(error instanceof AccountExistsError)) throw error;
        // Before the ACC load, so a wipe after a failed load still finds the key.
        const record = await loadRecord(store, error.address);
        if (record?.version === 2) deviceKey = record.deviceKey ?? record.staleDeviceKey;
      }
      const acc = await options.acc();
      return lookupAccount({
        store,
        indexer,
        module: acc.lookup,
        readFor: acc.readFor,
      });
    },

    async create() {
      runs++;
      try {
        const { disclosure } = options;
        if ((await options.ask(disclosure)) !== 'accepted') {
          throw new ProverConsentDeclinedError(disclosure.version);
        }
        await assertNoAccount(store);
        const acc = await options.acc();
        // The kernel holds the viewing secret from inside the prepare step, so it is disposed also
        // when that step throws.
        const kernel = new Kernel();
        try {
          const birth = await prepareSignedBirth({
            ledger,
            kernel,
            module: acc.birth,
            plan: acc.plan,
            verifierKey: acc.verifierKey,
            networkId: options.networkId,
            network: options.network,
            allowUnregistered: options.allowUnregistered === true,
            site,
            deviceKeys,
            randomBytes: platform.randomBytes,
          });
          deviceKey = birth.record.deviceKey;
          try {
            await accountConsentRecord(store, birth.record.address).write({
              version: disclosure.version,
              operator: disclosure.operator,
            });
            await run(acc, birth.record, birth.authority, birth.temporary);
          } finally {
            birth.authority.dispose();
            birth.temporary.dispose();
          }
        } finally {
          kernel.dispose();
        }
      } finally {
        runs--;
      }
    },

    async resume(found) {
      runs++;
      try {
        const { record, step } = found;
        if (step === 'update') {
          throw new RangeError(`This page cannot resume a birth at its ${step} step yet.`);
        }
        const acc = await options.acc();
        const { authority, temporary } = await openSignedBirth({
          ledger,
          circuits: acc.birth.pureCircuits,
          record,
          deviceKeys,
          // Before registration the device key opens both wraps without a prompt.
          passkey: {
            async readPrf({ first }) {
              const credential = record.passkey && fromHex(record.passkey.credentialId);
              if (!credential || !first)
                throw new RangeError('Missing activation credential or PRF input.');
              await options.tap('passkey');
              begin('passkey');
              const { prf, userVerified } = await webauthn.get({
                rpId: site.rpId,
                challenge: platform.randomBytes(32),
                allowCredentialIds: [credential],
                prf: { first },
              });
              return { ...prf, userVerified };
            },
          },
        });
        try {
          await run(acc, record, authority, temporary);
        } finally {
          authority.dispose();
          temporary.dispose();
        }
      } finally {
        runs--;
      }
    },

    async discard(found) {
      // The open run holds the record, and would write the mark again.
      if (runs > 0) throw new RangeError('A birth run is open. Discard after it ends.');
      await discardPendingPasskey(store, found.record);
    },

    async wipe() {
      // A run would write its record again, and its sends go on.
      if (runs > 0) throw new RangeError('A birth run is open. Wipe after it ends.');
      await store.wipe();
      if (deviceKey !== undefined) await deviceKeys.delete(deviceKey);
      deviceKey = undefined;
    },

    prompts: () => prompts,
  };
}
