import { openAccArtifact, type AccArtifact, type ArtifactRead } from './artifact.js';
import { armsOf, pinnedKey, type ArmsReport } from './deployed.js';
import { checkedModule } from './module.js';
import { AccountStateError, AmbiguousBindingError, UnknownBindingError } from './errors.js';
import { ACC_MANIFEST_SHA256 } from './pin.js';

/** `unsupported`: the build is known, but the caller must not build a call for it. */
export type BindingStatus = 'current' | 'supported' | 'unsupported';

/** A row stays while accounts of its build exist on a public network. Its status only moves down. */
export interface BindingRow {
  readonly manifestHash: string;
  readonly status: BindingStatus;
}

export const BINDINGS: readonly BindingRow[] = Object.freeze([
  Object.freeze({ manifestHash: ACC_MANIFEST_SHA256, status: 'current' }),
]);

export interface Identified extends Omit<ArmsReport, 'changed'> {
  readonly artifact: AccArtifact;
  readonly status: BindingStatus;
}

export interface BindingSource {
  /** Selects the files for a registered build. Supplied by openAccBuild. */
  readonly readFor: (row: BindingRow) => ArtifactRead;
}

export interface CompiledAcc {
  readonly Contract: new (witnesses: never) => object;
  readonly expectedVk: Readonly<Record<string, string>>;
  readonly ledger: (state: never) => unknown;
  readonly pureCircuits: unknown;
}

export interface AccBuild<M extends CompiledAcc> extends BindingSource {
  readonly artifact: AccArtifact;
  readonly module: M;
  /** Owner lookup takes serialized state. Other calls take the generated ledger directly. */
  readonly owner: BindingSource & {
    readonly module: {
      readonly ledger: (bytes: Uint8Array) => ReturnType<M['ledger']>;
      readonly pureCircuits: M['pureCircuits'];
    };
  };
  verifierKey(circuit: string): Promise<Uint8Array>;
}

// Only readers created here have a stable, verified manifest. Never cache arbitrary readers.
const verified = new WeakMap<BindingSource['readFor'], AccArtifact>();

/**
 * Open once per client. Load a trusted generated module after the platform runtimes.
 * For older registry rows the default source reads from a directory named by the manifest hash.
 */
export async function openAccBuild<M extends CompiledAcc>(
  read: ArtifactRead,
  load: (artifact: AccArtifact) => Promise<M>,
  historical: BindingSource['readFor'] = (row) => (path) => read(`${row.manifestHash}/${path}`),
): Promise<AccBuild<M>> {
  const artifact = await openAccArtifact(read);
  const module = await load(artifact);
  checkedModule(artifact, module);
  const { ContractState } = await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');
  const readFor = (row: BindingRow) =>
    row.manifestHash === artifact.binding.manifestHash ? read : historical(row);
  verified.set(readFor, artifact);
  const ledger = (bytes: Uint8Array): ReturnType<M['ledger']> => {
    try {
      return module.ledger(ContractState.deserialize(bytes).data as never) as ReturnType<
        M['ledger']
      >;
    } catch (cause) {
      throw new AccountStateError({ cause });
    }
  };
  return Object.freeze({
    artifact,
    module,
    readFor,
    owner: { readFor, module: { ledger, pureCircuits: module.pureCircuits } },
    verifierKey: (circuit: string) => artifact.read(`keys/${circuit}.verifier`),
  });
}

/**
 * Reads only the manifest of each row, checked against the row's hash. One failed read rejects
 * the call, because the skipped row could be a second match.
 */
export function identifyBinding(
  onChain: ReadonlyMap<string, string>,
  readFor: (row: BindingRow) => ArtifactRead,
): Promise<Identified> {
  return identifyIn(BINDINGS, onChain, readFor);
}

/** Not exported from the package, so that no caller can add its own row. */
export async function identifyIn(
  table: readonly BindingRow[],
  onChain: ReadonlyMap<string, string>,
  readFor: (row: BindingRow) => ArtifactRead,
): Promise<Identified> {
  const current = verified.get(readFor);
  const opened = await Promise.all(
    table.map(async (row) => ({
      row,
      artifact:
        current?.binding.manifestHash === row.manifestHash
          ? current
          : await openAccArtifact(readFor(row), row.manifestHash),
    })),
  );
  // An account with no key would match every build.
  const found = opened.filter(
    ({ artifact }) =>
      onChain.size > 0 &&
      [...onChain].every(([circuit, key]) => pinnedKey(artifact.manifest, circuit) === key),
  );
  const [first, ...rest] = found;
  if (!first) throw new UnknownBindingError();
  if (rest.length > 0) throw new AmbiguousBindingError(found.map(({ row }) => row.manifestHash));
  const { arms, missing } = armsOf(first.artifact.manifest, onChain);
  return { artifact: first.artifact, status: first.row.status, arms, missing };
}
