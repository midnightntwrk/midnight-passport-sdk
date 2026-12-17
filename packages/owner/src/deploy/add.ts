import {
  armsOf,
  readDeployedCircuits,
  type AccManifest,
  type ArmsReport,
  type ArmState,
} from '@midnight-ntwrk/mn-passport-contract';
import { PassportError } from '@midnight-ntwrk/mn-passport-core';
import { grantSpendCircuits, packWaves, type WavePrice } from './plan.js';
import type { Ledger } from './price.js';
import type { SignedBirthRecord } from './record.js';

/** No maintenance authority is left, so no circuit can be added. */
export class AuthorityRetiredError extends PassportError {
  readonly _tag = 'AuthorityRetiredError';
  readonly code = 'AUTHORITY_RETIRED';

  constructor() {
    super('The account has no maintenance authority left, so it cannot gain circuits.');
    this.name = 'AuthorityRetiredError';
  }
}

/** `true` while the account's maintenance authority has a key. */
export function canAddCircuits(ledger: Ledger, stateBytes: Uint8Array): boolean {
  return ledger.ContractState.deserialize(stateBytes).maintenanceAuthority.committee.length > 0;
}

export interface CircuitSets {
  readonly arms: ArmsReport['arms'];
  /** Counts only the circuits whose on-chain key is the pinned one. */
  readonly grantSpend: ArmState;
  /** `false` once the maintenance authority is retired. */
  readonly canAdd: boolean;
}

/** Which circuit sets the account holds, and whether it can still gain one. */
export async function readCircuitSets(
  ledger: Ledger,
  manifest: AccManifest,
  stateBytes: Uint8Array,
): Promise<CircuitSets> {
  const report = armsOf(manifest, await readDeployedCircuits(stateBytes));
  const set = grantSpendCircuits(manifest);
  const usable = set.filter(
    (c) => !report.missing.jubjub.includes(c) && !report.changed.includes(c),
  ).length;
  return {
    arms: report.arms,
    grantSpend: usable === set.length ? 'complete' : usable === 0 ? 'absent' : 'partial',
    canAdd: canAddCircuits(ledger, stateBytes),
  };
}

export interface AdditionOptions {
  readonly ledger: Ledger;
  /** The account's current state. */
  readonly state: Uint8Array;
  readonly circuits: readonly string[];
  readonly price: WavePrice;
  readonly headroom?: number;
}

/**
 * Appends updates for the circuits that neither the chain nor the plan has. Save the record, then
 * run `runBirth` with the key from `openAuthority`: it sends each update whose circuits the chain
 * lacks. Any set fits, such as a whole arm.
 */
export function planAddition<R extends SignedBirthRecord>(record: R, options: AdditionOptions): R {
  if (!canAddCircuits(options.ledger, options.state)) throw new AuthorityRetiredError();
  const onChain = new Set(
    options.ledger.ContractState.deserialize(options.state).operations().map(String),
  );
  const planned = new Set([...record.plan.waveOne, ...record.plan.updates.flat()]);
  const wanted = options.circuits.filter((c) => !onChain.has(c) && !planned.has(c));
  if (wanted.length === 0) return record;
  const updates = packWaves(wanted, options.price, options.headroom ?? 0.5);
  return { ...record, plan: { ...record.plan, updates: [...record.plan.updates, ...updates] } };
}
