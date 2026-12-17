import type { AccManifest } from '@midnight-ntwrk/mn-passport-contract';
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

/** The activation of the signed bootstrap. */
export const ACTIVATION_CIRCUIT = 'activate_initial_passkey';
/** The activation of the legacy boot commitment. The contract keeps it, but no birth deploys it. */
export const LEGACY_ACTIVATION_CIRCUIT = 'activate_initial_device_with_p256';

/** Refuses a plan whose wave 1 cannot activate, before anything is paid. */
export function requireActivation(plan: BirthPlan): void {
  if (!plan.waveOne.includes(ACTIVATION_CIRCUIT)) {
    throw new RangeError(`Wave 1 of the plan has no ${ACTIVATION_CIRCUIT}.`);
  }
}

export interface BirthPlanOptions {
  readonly manifest: Pick<AccManifest, 'circuits' | 'waveOne'>;
  readonly price: WavePrice;
}

/** The circuits that let a dApp's JubJub grant key spend under its grant. */
export function grantSpendCircuits(manifest: Pick<AccManifest, 'circuits'>): readonly string[] {
  return manifest.circuits.jubjub.filter((circuit) =>
    /^withdraw_.*_with_grant_jubjub$/.test(circuit),
  );
}

/**
 * The birth set is the shared circuits and the p256 circuits. The grant-spend set follows in its
 * own updates, so the price must know its keys.
 */
export function planBirth(options: BirthPlanOptions): BirthPlan {
  const { manifest, price } = options;
  // The rest of each block stays free for the sponsor's fee and other transactions.
  const headroom = 0.5;
  const legacy = LEGACY_ACTIVATION_CIRCUIT;
  // The manifest's wave 1 has the legacy activation.
  const waveOne = manifest.waveOne.p256.map((c) => (c === legacy ? ACTIVATION_CIRCUIT : c));
  if (price('deploy', waveOne) > headroom) throw new WaveTooLargeError(waveOne);
  const birth = [...manifest.circuits.shared, ...manifest.circuits.p256].filter(
    (c) => c !== legacy,
  );
  const rest = birth.filter(
    (circuit, i, all) => !waveOne.includes(circuit) && all.indexOf(circuit) === i,
  );
  return {
    waveOne,
    updates: [
      ...packWaves(rest, price, headroom),
      ...packWaves(grantSpendCircuits(manifest), price, headroom),
    ],
  };
}
