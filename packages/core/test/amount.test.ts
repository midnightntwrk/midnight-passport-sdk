import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeToken } from '@midnightntwrk/ledger-v9';
import {
  NIGHT_COLOR,
  NIGHT_DECIMALS,
  formatAmount,
  parseAmount,
} from '@midnight-ntwrk/mn-passport-core';

test('an amount above 2^53 keeps every digit, and one unit is not rounded away', () => {
  assert.equal(formatAmount(2n ** 64n + 1n, NIGHT_DECIMALS), '18446744073709.551617');
  assert.equal(formatAmount(1n, NIGHT_DECIMALS), '0.000001');
});

test('a whole amount has no point, and a fraction has no trailing zero', () => {
  assert.equal(formatAmount(100_000_000n, NIGHT_DECIMALS), '100');
  assert.equal(formatAmount(1_500_000n, NIGHT_DECIMALS), '1.5');
  assert.equal(formatAmount(0n, NIGHT_DECIMALS), '0');
  assert.equal(formatAmount(-1_500_000n, NIGHT_DECIMALS), '-1.5');
});

test('decimals that are not a whole number of 0 or more are refused', () => {
  assert.throws(() => formatAmount(1n, -1), RangeError);
  assert.throws(() => formatAmount(1n, 1.5), RangeError);
});

test('NIGHT_COLOR is the ledger native token', () => {
  assert.equal(NIGHT_COLOR, nativeToken().raw);
});

test('payment input keeps every digit or refuses the amount', () => {
  assert.equal(parseAmount('18446744073709.551617', NIGHT_DECIMALS), 2n ** 64n + 1n);
  assert.equal(parseAmount('1.5', NIGHT_DECIMALS), 1_500_000n);
  for (const text of ['1.0000001', '1.2.3', '-1', '1e3', '']) {
    assert.throws(() => parseAmount(text, NIGHT_DECIMALS), RangeError);
  }
});
