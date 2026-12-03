import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROTOCOL_VERSION, checkProtocolVersion } from '@midnight-ntwrk/mn-passport-protocol';

test('PROTOCOL_VERSION is frozen: a field write throws', () => {
  assert.ok(Object.isFrozen(PROTOCOL_VERSION));
  assert.throws(() => {
    (PROTOCOL_VERSION as { major: number }).major = 9;
  }, TypeError);
});

const OURS = { major: 2, minor: 3 };

test('checkProtocolVersion accepts only its own major through the supported minor', () => {
  assert.deepEqual(checkProtocolVersion({ major: 2, minor: 3 }, OURS), {
    ok: true,
  });
  assert.deepEqual(checkProtocolVersion({ major: 2, minor: 1 }, OURS), {
    ok: true,
  });
  assert.deepEqual(checkProtocolVersion({ major: 2, minor: 4 }, OURS), {
    ok: false,
    reason: 'higher-minor',
  });
  assert.deepEqual(checkProtocolVersion({ major: 3, minor: 0 }, OURS), {
    ok: false,
    reason: 'higher-major',
  });
  assert.deepEqual(checkProtocolVersion({ major: 1, minor: 9 }, OURS), {
    ok: false,
    reason: 'lower-major',
  });
});

test('checkProtocolVersion refuses a major that is not a number, as JSON can give it', () => {
  assert.equal(checkProtocolVersion({ major: NaN, minor: 0 }).ok, false);
  // @ts-expect-error: JSON can give a string where the type says number.
  assert.equal(checkProtocolVersion({ major: '2', minor: 0 }).ok, false);
});

test('checkProtocolVersion compares against this build by default', () => {
  assert.deepEqual(checkProtocolVersion({ major: 2, minor: 0 }), { ok: true });
  assert.equal(checkProtocolVersion({ major: 3, minor: 0 }).ok, false);
});
