// Values with an Effect 3 type, on midnight-js 5.0.3. tests/effect3-drift.test.mjs fails when it is out of date.
/** @type {Record<string, string[]>} */
export const EFFECT3_EXPORTS = {
  '@midnightntwrk/midnight-js': ['contracts', 'types'],
  '@midnightntwrk/midnight-js/contracts': ['Ledger9ContractLog'],
  '@midnightntwrk/midnight-js/protocol/v9': ['CompiledContract', 'ContractExecutable'],
  '@midnightntwrk/midnight-js/types': [
    'asContractAddress',
    'asEffectOption',
    'exitResultOrError',
    'makeLedger9ContractExecutableRuntime',
  ],
};
