import { browserPlatform } from '@midnight-ntwrk/mn-passport-adapter-browser';

const ZERO = '00'.repeat(32);

window.result = (async () => {
  await browserPlatform().loadRuntimes();
  const { buildAccCall } = await import('@midnight-ntwrk/mn-passport-core/chain');
  const runtime = await import('@midnightntwrk/midnight-js-protocol/v9/compact-runtime');
  const ledger = await import('@midnightntwrk/ledger-v9');
  const { toHex } = await import('@midnightntwrk/midnight-js/utils');
  const { Contract } = await import('../counter/compiled/contract/index.js');
  // The circuit check needs a real key on chain. This artifact pins it for the counter.
  const key = new Uint8Array(await (await fetch('/key')).arrayBuffer());
  const hash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', key)));
  const initial = await new Contract({}).initialState(runtime.createConstructorContext({}, ZERO));
  const state = initial.currentContractState;
  const operation = state.operation('increment');
  operation.verifierKey = key;
  state.setOperation('increment', operation);
  const artifact = {
    manifest: {
      files: new Map([['keys/increment.verifier', { sha256: hash }]]),
      circuits: { shared: ['increment'], jubjub: [], k256: [], p256: [] },
      toolchain: { runtime: '0.21.0' },
    },
    read: async () => key,
  };
  const tx = await buildAccCall({
    artifact,
    contract: Contract,
    witnesses: {},
    state: { address: ZERO, bytes: state.serialize(), block: { height: 1, hash: ZERO } },
    ledgerParameters: ledger.LedgerParameters.initialParameters().serialize(),
    zswapChainState: new ledger.ZswapChainState().serialize(),
    circuit: 'increment',
    args: [],
    coinPublicKey: ZERO,
    encryptionPublicKey: ZERO,
    networkId: 'undeployed',
    ttlSeconds: 60,
  });
  return tx.bytes.length;
})();
