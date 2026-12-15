declare const __DAPP_CONFIG__: {
  /** The Passport app origin. */
  readonly passportApp: string;
  readonly networkId: string;
  /** Who runs the prover, as the user sees the name. */
  readonly proverOperator: string;
  /** Hex. Empty on a network with no name registry. */
  readonly namesRoot: string;
};

/** The compiled ACC module of the keyed build. A future contract package export replaces it. */
declare module 'passport-acc-contract' {
  import type {
    GrantCheckModule,
    GrantWithdrawInput,
    SignInVerifier,
  } from '@midnight-ntwrk/mn-passport-connect';

  export const expectedVk: Readonly<Record<string, string>>;
  export const Contract: GrantWithdrawInput['contract'];
  export const ledger: GrantCheckModule['ledger'];
  export const pureCircuits: GrantCheckModule['pureCircuits'] &
    SignInVerifier['module']['pureCircuits'];
}
