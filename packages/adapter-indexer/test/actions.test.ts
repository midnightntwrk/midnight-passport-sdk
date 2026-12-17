import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HttpRequest } from '@midnight-ntwrk/mn-passport-core';
import { createReads } from '../dist/reads.js';
import { INDEXER_URL, ok, rejectsUnreachable } from './fakes.js';

const address = 'ab'.repeat(32);
const night = '00'.repeat(32);

// The shape that a local indexer 4.4.101 gave for a p256 birth. The deposit and the hashes are made up.
const tx = (n: number, height: number, start = 28, end = 28) => ({
  hash: String(n).repeat(64),
  block: { height, hash: String(n + 1).repeat(64), timestamp: 1795965222000 + height * 1000 },
  identifiers: [`00${'e'.repeat(64)}`, `00${'f'.repeat(64)}`],
  zswapStartIndex: start,
  zswapEndIndex: end,
  transactionResult: { status: 'SUCCESS' },
});
const deposit = {
  __typename: 'ContractCall',
  entryPoint: 'deposit_shielded',
  unshieldedBalances: [{ tokenType: night, amount: '1000' }],
  transaction: tx(3, 40, 35, 37),
};
const activate = {
  __typename: 'ContractCall',
  entryPoint: 'activate_initial_device_with_p256',
  unshieldedBalances: [],
  transaction: tx(2, 28),
};
const deploy = { __typename: 'ContractDeploy', unshieldedBalances: [], transaction: tx(1, 24) };
const answer = (actions: unknown[]) => ok({ data: { contract: { actions } } });

test('the actions read gives kind, circuit, ids, time, Zswap range, and balances', async () => {
  const sent: HttpRequest[] = [];
  const reads = createReads({
    indexerUrl: INDEXER_URL,
    http: async (request) => {
      sent.push(request);
      return answer([deposit, activate, deploy]);
    },
  });
  const actions = await reads.contractActions(address, 3);
  const body: unknown = JSON.parse(String(sent[0]?.body));
  assert.deepEqual(Reflect.get(Object(body), 'variables'), { address, limit: 3 });
  assert.deepEqual(
    actions?.map((a) => [a.kind, a.entryPoint, a.block.height, a.time]),
    [
      ['call', 'deposit_shielded', 40, 1795965262000],
      ['call', 'activate_initial_device_with_p256', 28, 1795965250000],
      ['deploy', undefined, 24, 1795965246000],
    ],
  );
  const [first] = actions ?? [];
  assert.deepEqual(first?.zswap, { start: 35n, end: 37n });
  assert.deepEqual([...(first?.unshieldedBalances ?? [])], [[night, 1000n]]);
  assert.deepEqual(first?.ids, [`00${'e'.repeat(64)}`, `00${'f'.repeat(64)}`]);
  assert.equal(first?.result, 'succeeded');
});

test('the actions at an address with no contract read as undefined', async () => {
  const reads = createReads({
    indexerUrl: INDEXER_URL,
    http: async () => ok({ data: { contract: null } }),
  });
  assert.equal(await reads.contractActions(address, 10), undefined);
});

const broken: readonly (readonly [string, unknown[]])[] = [
  ['an unknown action type', [{ ...deploy, __typename: 'ContractBurn' }]],
  ['a call with no circuit', [{ ...activate, entryPoint: null }]],
  [
    'an amount that is not a decimal',
    [{ ...deposit, unshieldedBalances: [{ tokenType: night, amount: '-1' }] }],
  ],
  [
    'no block time',
    [{ ...deploy, transaction: { ...tx(1, 24), block: { height: 24, hash: '2'.repeat(64) } } }],
  ],
  ['more actions than the limit', [deposit, activate]],
];
for (const [name, actions] of broken) {
  test(`actions with ${name} are IndexerUnreachableError`, async () => {
    const reads = createReads({ indexerUrl: INDEXER_URL, http: async () => answer(actions) });
    await rejectsUnreachable(() => reads.contractActions(address, 1), 'response');
  });
}
