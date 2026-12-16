import { Effect } from 'effect';
import type { Contract } from '@midnightntwrk/midnight-js-protocol/v9/compact-js';
import type { VerifierKey } from '@midnightntwrk/midnight-js/types';
import type { AccCallInput, UnprovenAccCall } from './acc-call.js';
import type { AbortSignalLike } from './seams/common.js';
import { UpstreamError } from './upstream-error.js';

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

// Reads identifiers only, never the message. Undefined when a getter throws.
function toUpstreamError(reason: unknown): UpstreamError | undefined {
  try {
    const ctor = field(reason, 'constructor');
    return new UpstreamError({
      sourceTag:
        text(field(reason, '_tag')) ??
        text(field(reason, 'name')) ??
        text(typeof ctor === 'function' ? ctor.name : undefined),
      sourceCode: text(field(reason, 'code')),
      cause: reason,
    });
  } catch {
    return undefined;
  }
}

const failed = (reason: unknown): Effect.Effect<never, UpstreamError> => {
  const error = toUpstreamError(reason);
  return error ? Effect.fail(error) : Effect.die(new UpstreamError({ cause: reason }));
};

/**
 * Every rejection becomes an `UpstreamError`, and a reason that cannot be read
 * a defect. Interruption aborts `signal`.
 */
export const fromPromise = <A>(
  run: (signal: AbortSignalLike) => Promise<A>,
): Effect.Effect<A, UpstreamError> =>
  Effect.catch(
    // `tryPromise` passes no signal to a function with no declared parameter.
    Effect.tryPromise({ try: (signal: AbortSignalLike) => run(signal), catch: (reason) => reason }),
    failed,
  );

// The ACC keeps no private state.
type Acc = Contract<undefined>;

/** Builds the call from the given state only, with no check of the circuits. */
export const unprovenAccCall = (
  input: AccCallInput,
): Effect.Effect<UnprovenAccCall, UpstreamError> =>
  fromPromise(async () => {
    const [{ CompiledContract }, { createUnprovenCallTxFromInitialStates }, types] =
      await Promise.all([
        import('@midnightntwrk/midnight-js-protocol/v9/compact-js'),
        import('@midnightntwrk/midnight-js/contracts'),
        import('@midnightntwrk/midnight-js/types'),
      ]);
    class ArtifactKeys extends types.ZKConfigProvider<string> {
      // midnight-js 5.0.3 reads no key here. A later version gets only keys that match the pin.
      override async getVerifierKey(circuit: string): Promise<VerifierKey> {
        return types.createVerifierKey(await input.artifact.read(`keys/${circuit}.verifier`));
      }
      override getZKIR(): Promise<never> {
        return Promise.reject(new Error('A call build reads no ZKIR.'));
      }
      override getProverKey(): Promise<never> {
        return Promise.reject(new Error('A call build reads no proving key.'));
      }
      override getArtifactRuntimeVersion(): Promise<string> {
        return Promise.resolve(input.artifact.manifest.toolchain.runtime);
      }
    }
    // The pin covers the module, but its generated types never reach the SDK, so no check can prove
    // these two casts.
    const ctor = input.contract as Parameters<typeof CompiledContract.make<Acc>>[1];
    const compiled = CompiledContract.make('account', ctor).pipe(
      CompiledContract.withWitnesses(input.witnesses as Contract.Witnesses<Acc>),
      // The type asks for a path, but no code on this path reads it.
      CompiledContract.withCompiledFileAssets(''),
    );
    // findDeployedContract refuses an account that lacks a circuit on chain, so the call is built
    // from the given states.
    const call = await createUnprovenCallTxFromInitialStates(
      new ArtifactKeys(),
      {
        compiledContract: compiled,
        circuitId: input.circuit,
        contractAddress: input.state.address,
        coinPublicKey: input.coinPublicKey,
        initialContractState: types.SerializedContractState.fromBytes('v9', input.state.bytes),
        initialZswapChainState: types.SerializedZswapChainState.fromBytes(
          'v9',
          input.zswapChainState,
        ),
        ledgerParameters: types.SerializedLedgerParameters.fromBytes('v9', input.ledgerParameters),
        config: { networkId: input.networkId, ttlSeconds: input.ttlSeconds },
        args: [...input.args],
      },
      input.encryptionPublicKey,
    );
    // The module's generated types own the shape, so it stays `unknown` here.
    const result: unknown = call.private.result;
    return { bytes: call.private.unprovenTx.serialize(), result };
  });
