import { test } from 'node:test';
import assert from 'node:assert/strict';

test('connect exports the consent gate, the sign-in request, answer and check, the grant withdraw and the ceremony', async () => {
  const entry = await import('@midnight-ntwrk/mn-passport-connect');
  assert.deepEqual(Object.keys(entry).sort(), [
    'GrantAnswerError',
    'GrantSpendRefusedError',
    'ProverConsentDeclinedError',
    'ProverConsentRecordError',
    'checkHeldGrant',
    'connect',
    'grantKey',
    'proverDisclosure',
    'readSignInAnswer',
    'receiveGrant',
    'reconcileGrantWithdrawal',
    'requestGrant',
    'resumeConnection',
    'signInUrl',
    'storeConsentRecord',
    'verifySignIn',
    'withProverConsent',
    'withdrawWithGrant',
  ]);
});
