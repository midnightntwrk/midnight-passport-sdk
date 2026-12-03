import type {
  CallOptions,
  Prover,
  Sender,
  TransactionStatus,
} from '@midnight-ntwrk/mn-passport-core';
import {
  buildGrantSpend,
  type GrantSpendInput,
  type HeldGrant,
  type UnshieldedGrantSpend,
} from '@midnight-ntwrk/mn-passport-core/chain';

export interface GrantWithdrawInput extends Omit<GrantSpendInput, 'options'> {
  readonly prover: Pick<Prover, 'prove'>;
  /** Its fee payer pays the call. The account and the grant key pay nothing. */
  readonly sender: Pick<Sender, 'send'>;
  /** Bounds each wait on the chain. */
  readonly timeoutMs: number;
}

export interface GrantWithdrawal {
  readonly status: TransactionStatus;
  /** Store it in place of the old one: the next spend needs the new spent total. */
  readonly grant: HeldGrant;
}

/**
 * Withdraws under a grant key, with no owner key and no prompt, and waits until `final`. A spend
 * that the account would refuse rejects with `GrantSpendRefusedError` before any proof.
 */
export async function withdrawWithGrant(
  input: GrantWithdrawInput,
  spend: UnshieldedGrantSpend,
  options: CallOptions = {},
): Promise<GrantWithdrawal> {
  let spent = input.grant.opening.spent;
  const status = await input.sender.send(
    async (o) => {
      const built = await buildGrantSpend({ ...input, options: o }, spend);
      spent = built.spent;
      return input.prover.prove(built.transaction, [built.circuit], o);
    },
    { account: input.grant.address, until: 'final', timeoutMs: input.timeoutMs, ...options },
  );
  const { grant } = input;
  return { status, grant: { ...grant, opening: { ...grant.opening, spent } } };
}
