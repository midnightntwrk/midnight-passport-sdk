import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkGrantScope,
  readRequestedGrants,
  requestedGrantsJson,
} from '@midnight-ntwrk/mn-passport-protocol';
import type {
  GrantBounds,
  GrantScope,
  GrantScopeRule,
  RequestedGrant,
} from '@midnight-ntwrk/mn-passport-protocol';

const hex = (byte: string) => byte.repeat(32);
const bounds: GrantBounds = {
  color: hex('00'),
  perCallCap: 100n,
  cap: 1000n,
  maxCoinValue: 100n,
  expiresAt: null,
  recipient: null,
  caller: null,
};
type Spend = Extract<GrantScope, { bounds: GrantBounds }>;
const spend = (operations: Spend['operations'], changes: Partial<GrantBounds> = {}): Spend => ({
  operations,
  read: false,
  bounds: { ...bounds, ...changes },
});
const unshielded = spend(['withdraw_unshielded']);
const wireBounds = {
  color: hex('00'),
  per_call_cap: '100',
  cap: '1000',
  max_coin_value: '100',
  expires_at: 0,
  recipient: null,
};
const withdraw = { slot: 0, scope: ['midnight:account:withdraw_unshielded'], bounds: wireBounds };
const read = { slot: 1, scope: ['midnight:account:read'] };

test('each issue rule refuses its scope', () => {
  const cases: [GrantScope, GrantScopeRule][] = [
    [spend(['withdraw_unshielded', 'withdraw_unshielded']), 'duplicate_operation'],
    [spend(['withdraw_shielded']), 'shielded_without_read'],
    [spend(['withdraw_shielded_to_contract']), 'shielded_without_read'],
    [
      spend(['withdraw_unshielded'], { perCallCap: 1001n, maxCoinValue: 1001n }),
      'per_call_above_cap',
    ],
    [spend(['withdraw_unshielded'], { cap: 0n, perCallCap: 0n }), 'zero_cap'],
    [spend(['withdraw_unshielded'], { maxCoinValue: 99n }), 'coin_bound_below_per_call'],
    [
      spend(['withdraw_unshielded'], { recipient: { kind: 'zswap', value: hex('aa') } }),
      'recipient_not_honored',
    ],
    [
      {
        ...spend(['withdraw_unshielded', 'withdraw_shielded'], {
          recipient: { kind: 'user', value: hex('aa') },
        }),
        read: true,
      },
      'recipient_not_honored',
    ],
    [spend(['withdraw_unshielded'], { cap: 1n << 128n }), 'out_of_range'],
    [spend(['withdraw_unshielded'], { perCallCap: -1n }), 'out_of_range'],
    [spend(['withdraw_unshielded'], { expiresAt: 0 }), 'out_of_range'],
    [spend(['withdraw_unshielded'], { expiresAt: 1.5 }), 'out_of_range'],
    [spend(['withdraw_unshielded'], { color: hex('AA') }), 'out_of_range'],
    [spend(['withdraw_unshielded'], { caller: 'aa' }), 'out_of_range'],
  ];
  for (const [scope, rule] of cases) assert.deepEqual(checkGrantScope(scope), { ok: false, rule });
});

test('the limits at their edges pass', () => {
  const edges: GrantScope[] = [
    unshielded,
    spend(['withdraw_unshielded'], { perCallCap: 0n }),
    spend(['withdraw_unshielded'], { cap: (1n << 128n) - 1n }),
    spend(['withdraw_unshielded'], { recipient: { kind: 'user', value: hex('aa') } }),
    {
      operations: ['withdraw_shielded_to_contract'],
      read: true,
      bounds: { ...bounds, recipient: { kind: 'contract', value: hex('aa') }, caller: hex('bb') },
    },
    { operations: [], read: true },
  ];
  for (const scope of edges) assert.deepEqual(checkGrantScope(scope), { ok: true });
});

test('the wire form reads back to the same scope', () => {
  const grants: RequestedGrant[] = [
    { slot: 0, scope: unshielded },
    {
      slot: 1,
      scope: {
        operations: ['withdraw_shielded'],
        read: true,
        bounds: {
          ...bounds,
          maxCoinValue: 1000n,
          expiresAt: 1792600000,
          recipient: { kind: 'zswap', value: hex('aa') },
          caller: hex('bb'),
        },
      },
    },
    { slot: 255, scope: { operations: [], read: true } },
  ];
  const json = requestedGrantsJson(grants);
  assert.deepEqual(json[1], {
    slot: 1,
    scope: ['midnight:account:read', 'midnight:account:withdraw_shielded'],
    bounds: {
      color: hex('00'),
      per_call_cap: '100',
      cap: '1000',
      max_coin_value: '1000',
      expires_at: 1792600000,
      recipient: { kind: 'zswap', value: hex('aa') },
      caller: hex('bb'),
    },
  });
  assert.deepEqual(readRequestedGrants(JSON.parse(JSON.stringify(json))), grants);
});

test('a shielded withdraw implies read', () => {
  const shielded = { ...withdraw, scope: ['midnight:account:withdraw_shielded'] };
  const grants = readRequestedGrants([shielded]);
  assert.ok(typeof grants !== 'string');
  assert.equal(grants[0]?.scope.read, true);
});

test('a scope that the account cannot issue is invalid_scope', () => {
  const refused: unknown[][] = [
    [{ ...read, scope: ['midnight:account:signin'] }],
    [{ ...withdraw, scope: [...withdraw.scope, ...withdraw.scope] }],
    [withdraw, { ...read, slot: 0 }],
    [{ ...read, bounds: wireBounds }],
    [{ ...withdraw, bounds: undefined }],
    [{ ...withdraw, bounds: { ...wireBounds, per_call_cap: '1001' } }],
    [{ ...withdraw, bounds: { ...wireBounds, recipient: { kind: 'contract', value: hex('aa') } } }],
  ];
  for (const grants of refused) {
    // Through JSON, as on the wire, which drops a member set to undefined.
    assert.equal(readRequestedGrants(JSON.parse(JSON.stringify(grants))), 'invalid_scope');
  }
});

test('a member of the wrong form is invalid_request', () => {
  const withBounds = (members: object) => [{ ...withdraw, bounds: { ...wireBounds, ...members } }];
  const refused: unknown[] = [
    [],
    [{ ...read, slot: 256 }],
    [{ ...read, scope: [] }],
    withBounds({ cap: (1n << 128n).toString() }),
    withBounds({ cap: '0100' }),
    withBounds({ cap: 1000 }),
    withBounds({ expires_at: '0' }),
    withBounds({ recipient: { kind: 'other', value: hex('aa') } }),
    withBounds({ caller: null }),
  ];
  for (const grants of refused) assert.equal(readRequestedGrants(grants), 'invalid_request');
  assert.ok(Array.isArray(readRequestedGrants(withBounds({ cap: (2n ** 128n - 1n).toString() }))));
});
