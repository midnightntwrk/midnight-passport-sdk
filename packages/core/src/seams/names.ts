import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress } from './common.js';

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
