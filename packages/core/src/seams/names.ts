import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress, TransactionId } from './common.js';

/** The label rule of the name registry: 1 to 32 lowercase letters, digits, and inner hyphens. */
const NAME_LABEL = /^(?=.{1,32}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export const isNameLabel = (label: string): boolean => NAME_LABEL.test(label);

export interface Names {
  /** The full name that a registration of `label` writes. Throws `InvalidNameError`. */
  fullName(label: string): string;
  /**
   * The contract that a full name points to. Rejects with `NameNotRegisteredError`,
   * `NameRefusedError`, `NamesUnreachableError`, or `InvalidNameError`.
   */
  resolve(name: string, options?: CallOptions): Promise<ContractAddress>;
  /** The full names under the parent that `account` owns and that resolve to it. */
  namesOf(account: ContractAddress, options?: CallOptions): Promise<readonly string[]>;
  /** Throws `InvalidNameError`. Rejects as `resolve` does. */
  check(label: string, options?: CallOptions): Promise<NameAvailability>;
  /**
   * Registers `label` under the parent with the account as owner and target. A name that the
   * account owns and that resolves to it is a success. Rejects with `NameTakenError`,
   * `NameClosedError`, `NameWriteFailedError`, a seam error of the prover, the fees, or the
   * broadcast, or as `resolve` does. An abort stops the next seam call, not a running name SDK
   * step.
   */
  register(
    label: string,
    account: ContractAddress,
    options?: RegisterNameOptions,
  ): Promise<NameRegistered>;
}

export interface NameAvailability {
  readonly available: boolean;
  /** Anyone can register under the parent, at a price of 0. */
  readonly free: boolean;
}

export type NameStep = 'quoting' | 'registering' | 'done';

export interface RegisterNameOptions extends CallOptions {
  readonly onProgress?: (step: NameStep) => void;
}

export interface NameRegistered {
  readonly fullName: string;
  /** `undefined` when the account owned the name before the call. */
  readonly transactionId: TransactionId | undefined;
}

export class InvalidNameError extends PassportError {
  static {
    this.prototype.name = 'InvalidNameError';
  }

  readonly _tag = 'InvalidNameError' as const;
  readonly code = 'INVALID_NAME' as const;

  constructor() {
    super('The name breaks the label rule of the name registry.');
  }
}

export class NameNotRegisteredError extends PassportError {
  static {
    this.prototype.name = 'NameNotRegisteredError';
  }

  readonly _tag = 'NameNotRegisteredError' as const;
  readonly code = 'NAME_NOT_REGISTERED' as const;
  readonly fullName: string;

  constructor(fullName: string) {
    super(`No one has registered "${fullName}".`);
    this.fullName = fullName;
  }
}

/** A read failed or ran out of time. It never means that the name is free. */
export class NamesUnreachableError extends PassportError {
  static {
    this.prototype.name = 'NamesUnreachableError';
  }

  readonly _tag = 'NamesUnreachableError' as const;
  readonly code = 'NAMES_UNREACHABLE' as const;

  constructor() {
    super('The name registry could not be read.');
  }
}

/**
 * `resolver`: a resolver on the path failed its checks. `not-a-contract`: the name points to a
 * wallet. `no-account` and `unknown-build`: the target is not an account of a known build.
 */
export type NameRefusal = 'resolver' | 'not-a-contract' | 'no-account' | 'unknown-build';

/** Do not trust the name. */
export class NameRefusedError extends PassportError {
  static {
    this.prototype.name = 'NameRefusedError';
  }

  readonly _tag = 'NameRefusedError' as const;
  readonly code = 'NAME_REFUSED' as const;
  readonly reason: NameRefusal;

  constructor(reason: NameRefusal) {
    super(`The name is refused (${reason}).`);
    this.reason = reason;
  }
}

/** Someone else owns the name. Ask for another label. */
export class NameTakenError extends PassportError {
  static {
    this.prototype.name = 'NameTakenError';
  }

  readonly _tag = 'NameTakenError' as const;
  readonly code = 'NAME_TAKEN' as const;
  readonly fullName: string;

  constructor(fullName: string) {
    super(`"${fullName}" belongs to someone else.`);
    this.fullName = fullName;
  }
}

/** `closed`: only the parent's owner registers under it. `not-free`: a registration costs a price. */
export class NameClosedError extends PassportError {
  static {
    this.prototype.name = 'NameClosedError';
  }

  readonly _tag = 'NameClosedError' as const;
  readonly code = 'NAME_CLOSED' as const;
  readonly reason: 'closed' | 'not-free';

  constructor(reason: 'closed' | 'not-free') {
    super(`The parent does not register names for free (${reason}).`);
    this.reason = reason;
  }
}

/** The registration did not complete. Call `register` again: it finds a name that did land. */
export class NameWriteFailedError extends PassportError {
  static {
    this.prototype.name = 'NameWriteFailedError';
  }

  readonly _tag = 'NameWriteFailedError' as const;
  readonly code = 'NAME_WRITE_FAILED' as const;
  /** Set when the transaction is on chain and failed. */
  readonly transactionId: TransactionId | undefined;

  constructor(transactionId: TransactionId | undefined) {
    super('The name registration did not complete.');
    this.transactionId = transactionId;
  }
}
