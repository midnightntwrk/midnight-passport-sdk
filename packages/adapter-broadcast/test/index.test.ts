import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the entry exports the adapters only', async () => {
  const entry = await import('@passport-internal/adapter-broadcast');
  assert.deepEqual(Object.keys(entry).sort(), [
    'SponsorAlteredError',
    'nodeBroadcast',
    'sponsorFees',
  ]);
});
