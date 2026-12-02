import { NIGHT_COLOR } from '../amount.js';
import { fromHex } from '../hex.js';
import type { AccountLedgerOf } from '../inbox/ledger.js';
import { resolveAccount, type ResolveAccountInput } from '../names.js';
import { PassportError } from '../passport-error.js';
import type { CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';
import type { Names } from '../seams/names.js';
import { readUnshielded } from './holdings.js';
import type { Payments } from './pay.js';

export interface NamePayerInput {
  readonly names: Pick<Names, 'fullName' | 'resolve'>;
  readonly indexer: Pick<Indexer, 'contractState'>;
  readonly readFor: ResolveAccountInput['readFor'];
  /** The `ledger` function of the pinned build. */
  readonly ledger: AccountLedgerOf;
  /** With `relay`, for the payer's account. */
  readonly payments: Payments;
  readonly payer: ContractAddress;
}

export interface NamePaid {
  readonly payment: string;
  readonly fullName: string;
  readonly account: ContractAddress;
  readonly outcome: 'sent' | 'returned';
}

/** Nothing was sent. */
export class NotEnoughFundsError extends PassportError {
  readonly _tag = 'NotEnoughFundsError';
  readonly code = 'NOT_ENOUGH_FUNDS';

  constructor() {
    super('The account holds less NIGHT than the amount.');
    this.name = 'NotEnoughFundsError';
  }
}

export interface NamePayer {
  /**
   * Pays NIGHT to the account that `<label>.<parent>` points to, with one prompt. Before the
   * prompt it rejects with `InvalidNameError`, `NameNotRegisteredError`, `NameRefusedError` (not an
   * account of a known build), or `NotEnoughFundsError`. A dismissed prompt rejects with
   * `CancelledError` (`by: 'user'`). Otherwise it rejects as `Payments.pay` does.
   */
  payName(label: string, amount: bigint, options?: CallOptions): Promise<NamePaid>;
}

const NIGHT = fromHex(NIGHT_COLOR) ?? new Uint8Array(32);

export function namePayer(input: NamePayerInput): NamePayer {
  return {
    async payName(label, amount, options) {
      const fullName = input.names.fullName(label);
      const { address } = await resolveAccount(input, fullName, options);
      const state = await input.indexer.contractState(input.payer, options);
      const held = state ? (await readUnshielded(state, input.ledger)).get(NIGHT_COLOR) : undefined;
      if ((held ?? 0n) < amount) throw new NotEnoughFundsError();
      const paid = await input.payments.pay({
        kind: 'account',
        color: NIGHT,
        amount,
        to: address,
        name: fullName,
        ...options,
      });
      return { payment: paid.payment, fullName, account: address, outcome: paid.outcome ?? 'sent' };
    },
  };
}
