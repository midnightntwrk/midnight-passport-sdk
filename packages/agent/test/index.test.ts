import { test } from 'node:test';
import assert from 'node:assert/strict';

test('agent exports the ceremony, the state codec, the spend, and the prover consent gate', async () => {
  const entry = await import('@midnight-ntwrk/mn-passport-agent');
  assert.deepEqual(Object.keys(entry).sort(), [
    'GrantAnswerError',
    'GrantSpendRefusedError',
    'ProverConsentDeclinedError',
    'ProverConsentRecordError',
    'be32',
    'checkHeldGrant',
    'createSoftwareKeyProvider',
    'decodeAgentState',
    'encodeAgentState',
    'proverDisclosure',
    'randomJubjubScalar',
    'receiveAgentGrant',
    'reconcileGrantWithdrawal',
    'requestAgentGrant',
    'storeConsentRecord',
    'withProverConsent',
    'withdrawWithGrant',
  ]);
});
