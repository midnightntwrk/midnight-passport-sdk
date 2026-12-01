import * as acc from '@midnight-ntwrk/mn-passport-contract';
import type { CallOptions, ContractAddress } from './seams/common.js';
import { IndexerUnreachableError, type Indexer } from './seams/indexer.js';
import { NameRefusedError, NamesUnreachableError, type Names } from './seams/names.js';

export interface ResolveAccountInput {
  readonly names: Pick<Names, 'resolve'>;
  readonly indexer: Pick<Indexer, 'contractState'>;
  /** Reads the manifest of a build in the binding registry. */
  readonly readFor: (row: acc.BindingRow) => acc.ArtifactRead;
}

export interface ResolvedAccount {
  readonly address: ContractAddress;
  readonly binding: acc.Identified;
}

/**
 * The account that a full name points to. Rejects with `NameRefusedError` when the target is not
 * an account of a known build, and with the errors of `Names.resolve`.
 */
export async function resolveAccount(
  input: ResolveAccountInput,
  name: string,
  options?: CallOptions,
): Promise<ResolvedAccount> {
  const address = await input.names.resolve(name, options);
  let state: Awaited<ReturnType<Indexer['contractState']>>;
  try {
    state = await input.indexer.contractState(address, options);
  } catch (e) {
    throw e instanceof IndexerUnreachableError ? new NamesUnreachableError() : e;
  }
  if (state === undefined) throw new NameRefusedError('no-account');
  try {
    const onChain = await acc.readDeployedCircuits(state.bytes);
    return { address, binding: await acc.identifyBinding(onChain, input.readFor) };
  } catch (e) {
    if (
      e instanceof acc.AccountStateError ||
      e instanceof acc.UnknownBindingError ||
      e instanceof acc.AmbiguousBindingError
    ) {
      throw new NameRefusedError('unknown-build');
    }
    throw e;
  }
}
