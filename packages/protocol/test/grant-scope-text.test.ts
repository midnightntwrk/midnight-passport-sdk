import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeGrantScope } from '@midnight-ntwrk/mn-passport-protocol';
import type { GrantBounds, GrantScope } from '@midnight-ntwrk/mn-passport-protocol';

const hex = (byte: string) => byte.repeat(32);
const bounds: GrantBounds = {
  color: hex('00'),
  perCallCap: 100n,
  cap: 1000n,
  maxCoinValue: 100n,
  expiresAt: 1_796_000_000,
  recipient: { kind: 'zswap', value: hex('aa') },
  caller: hex('cc'),
};
type Spend = Extract<GrantScope, { bounds: GrantBounds }>;
const shielded: Spend = { operations: ['withdraw_shielded'], read: true, bounds };
const utc = { timeZone: 'UTC' };
const text = (scope: GrantScope, timeZone = 'UTC') => describeGrantScope(scope, { timeZone });
const withBounds = (changes: Partial<GrantBounds>): Spend => ({
  ...shielded,
  bounds: { ...bounds, ...changes },
});

test('a change to any scope field changes the text', () => {
  // Typed by key, so a new bounds field fails the build until it has a case here.
  const changes: Record<keyof GrantBounds, Partial<GrantBounds>> = {
    color: { color: hex('01') },
    perCallCap: { perCallCap: 99n },
    cap: { cap: 999n },
    maxCoinValue: { maxCoinValue: 101n },
    expiresAt: { expiresAt: 1_796_000_060 },
    recipient: { recipient: { kind: 'zswap', value: hex('ab') } },
    caller: { caller: hex('cd') },
  };
  const base = text(shielded);
  for (const [field, change] of Object.entries(changes)) {
    assert.notDeepEqual(text(withBounds(change)), base, field);
  }
  const unshielded: Spend = {
    operations: ['withdraw_unshielded'],
    read: false,
    bounds: { ...bounds, recipient: null },
  };
  // Pairs that differ in one member, typed by key like the bounds above.
  const pairs: Record<keyof Spend, [Spend, Spend]> = {
    operations: [shielded, { ...shielded, operations: ['withdraw_shielded_to_contract'] }],
    read: [unshielded, { ...unshielded, read: true }],
    bounds: [shielded, withBounds({ cap: 1n })],
  };
  for (const [member, [one, other]] of Object.entries(pairs)) {
    assert.notDeepEqual(text(one), text(other), member);
  }
});

test('amounts are exact, with no rounding', () => {
  const lines = text(withBounds({ perCallCap: 1_000_001n, cap: 2n ** 128n - 1n }));
  assert.ok(lines.includes('At most 1,000,001 atomic units in one call.'));
  assert.ok(
    lines.includes(
      'At most 340,282,366,920,938,463,463,374,607,431,768,211,455 atomic units in total, for the life of the grant.',
    ),
  );
});

test('the end time drops its seconds and follows the given zone', () => {
  // 2026/12/05 20:00:59 UTC.
  const scope = withBounds({ expiresAt: 1_796_500_859 });
  assert.equal(text(scope).at(-1), 'Withdrawals end on 2026/12/05 at 20:00 (GMT+0).');
  assert.equal(
    text(scope, 'America/Argentina/Buenos_Aires').at(-1),
    'Withdrawals end on 2026/12/05 at 17:00 (GMT-3).',
  );
  assert.throws(() => text(scope, 'Nowhere/City'), RangeError);
});

test('an end past the range of Date still shows', () => {
  assert.equal(
    text(withBounds({ expiresAt: 9_000_000_000_000 })).at(-1),
    'Withdrawals end at UNIX time 9000000000000.',
  );
});

test('an open recipient, caller, or end is said in words', () => {
  const lines = text(withBounds({ recipient: null, caller: null, expiresAt: null }));
  assert.ok(lines.includes('To any recipient.'));
  assert.ok(lines.includes('Through any caller: the grantee itself or any contract.'));
  assert.equal(
    lines.at(-1),
    'Withdrawals never end. They stay allowed until the grant is revoked.',
  );
});

test('a read-only scope gives no amount and no end of withdrawals', () => {
  assert.deepEqual(describeGrantScope({ operations: [], read: true }, utc), [
    "May see every shielded token the account holds, now and later, of every color, until the account's encryption key is rotated, as a revoke does. It keeps what it saw before. The spend limits and the end of withdrawals do not limit this.",
  ]);
});

test('the coin bound says when it has no effect', () => {
  const unshielded: GrantScope = {
    operations: ['withdraw_unshielded'],
    read: false,
    bounds: { ...bounds, recipient: null },
  };
  assert.ok(
    text(unshielded).includes(
      'Shielded coin bound: 100 atomic units. It has no effect, because this grant has no shielded withdrawal.',
    ),
  );
  assert.ok(text(shielded)[1]?.endsWith('Shielded withdrawals need this.'));
});
