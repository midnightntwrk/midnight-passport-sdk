import { test } from 'node:test';
import assert from 'node:assert/strict';

test('agent exports the prover consent gate and the grant check', async () => {
  const entry = await import('@midnight-ntwrk/mn-passport-agent');
  assert.deepEqual(Object.keys(entry).sort(), [
    'ProverConsentDeclinedError',
    'ProverConsentRecordError',
    'checkHeldGrant',
    'proverDisclosure',
    'storeConsentRecord',
    'withProverConsent',
  ]);
});
