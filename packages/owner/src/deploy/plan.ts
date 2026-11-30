import type { AccArm, AccManifest } from '@midnight-ntwrk/mn-passport-contract';
import { PassportError } from '@midnight-ntwrk/mn-passport-core';

export type WaveKind = 'deploy' | 'update';

/** The largest share of any block limit that the wave's transaction uses. */
export type WavePrice = (kind: WaveKind, circuits: readonly string[]) => number;

export interface BirthPlan {
  /** From the manifest. It fixes the address, so it is never repacked. */
  readonly waveOne: readonly string[];
  /** One maintenance update each, in counter order. */
  readonly updates: readonly (readonly string[])[];
}

export class WaveTooLargeError extends PassportError {
  readonly _tag = 'WaveTooLargeError';
  readonly code = 'WAVE_TOO_LARGE';
  readonly circuits: readonly string[];

  constructor(circuits: readonly string[]) {
    super(`The wave [${circuits.join(', ')}] does not fit in a block within the headroom.`);
    this.name = 'WaveTooLargeError';
    this.circuits = circuits;
  }
}

/** Packs in the given order. Each wave is as large as fits. */
export function packWaves(
  circuits: readonly string[],
  price: WavePrice,
  headroom: number,
): (readonly string[])[] {
  const waves: string[][] = [];
  let current: string[] = [];
  for (const circuit of circuits) {
    const next = [...current, circuit];
    if (price('update', next) <= headroom) {
      current = next;
      continue;
    }
    if (current.length === 0) throw new WaveTooLargeError([circuit]);
    waves.push(current);
    current = [circuit];
    if (price('update', current) > headroom) throw new WaveTooLargeError(current);
  }
  if (current.length > 0) waves.push(current);
  return waves;
}

/** 0: the legacy boot commitment. 1: the signed bootstrap, with no passkey at the deploy. */
export type BootstrapMode = 0 | 1;

/** The p256 activation of each mode. The contract refuses it in the other mode. */
export const ACTIVATION_CIRCUIT: Readonly<Record<BootstrapMode, string>> = {
  0: 'activate_initial_device_with_p256',
  1: 'activate_initial_passkey',
};

/** Refuses a plan whose wave 1 cannot activate in `mode`, before anything is paid. */
export function requireActivation(plan: BirthPlan, mode: BootstrapMode): void {
  if (!plan.waveOne.includes(ACTIVATION_CIRCUIT[mode])) {
    throw new RangeError(`Wave 1 of the plan has no ${ACTIVATION_CIRCUIT[mode]}.`);
  }
}

export interface BirthPlanOptions {
  readonly manifest: Pick<AccManifest, 'circuits' | 'waveOne'>;
  readonly arm: AccArm;
  readonly price: WavePrice;
  /** The rest of each block stays free for the sponsor's fee and other transactions. */
  readonly headroom?: number;
  /** Circuits to add right after the birth set, such as the grant-spend set. */
  readonly then?: readonly string[];
  /** Default: 0. Mode 1 needs the p256 arm. */
  readonly mode?: BootstrapMode;
}

/** The birth set is the shared circuits and the circuits of one arm. */
export function planBirth(options: BirthPlanOptions): BirthPlan {
  const { manifest, arm, price } = options;
  const headroom = options.headroom ?? 0.5;
  if (!(headroom > 0 && headroom <= 1)) throw new RangeError('headroom must be in (0, 1].');
  const mode = options.mode ?? 0;
  if (mode === 1 && arm !== 'p256') throw new RangeError('A mode 1 birth needs the p256 arm.');
  const other = ACTIVATION_CIRCUIT[mode === 1 ? 0 : 1];
  // The manifest's wave 1 has the mode 0 activation.
  const waveOne = manifest.waveOne[arm].map((c) => (c === other ? ACTIVATION_CIRCUIT[mode] : c));
  if (price('deploy', waveOne) > headroom) throw new WaveTooLargeError(waveOne);
  const birth = [...manifest.circuits.shared, ...manifest.circuits[arm]].filter((c) => c !== other);
  const rest = birth.filter(
    (circuit, i, all) => !waveOne.includes(circuit) && all.indexOf(circuit) === i,
  );
  const then = (options.then ?? []).filter((circuit) => !birth.includes(circuit));
  return {
    waveOne,
    updates: [...packWaves(rest, price, headroom), ...packWaves(then, price, headroom)],
  };
}
