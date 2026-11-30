import { test } from 'node:test';
import assert from 'node:assert/strict';
import { midnightChainId } from '@midnight-ntwrk/mn-passport-protocol';

test('a registered network gives its MIP-0008 genesis hash', () => {
  assert.deepEqual(
    ['mainnet', 'preprod', 'preview'].map((name) => midnightChainId(`midnight:${name}`)),
    [
      {
        caip2Id: 'midnight:mainnet',
        networkId: 'mainnet',
        genesisHash: '1941ca8e2bb88146c14dea084d3be7eb6e96ca7135429c543848b628124f2854',
      },
      {
        caip2Id: 'midnight:preprod',
        networkId: 'preprod',
        genesisHash: 'df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b',
      },
      {
        caip2Id: 'midnight:preview',
        networkId: 'preview',
        genesisHash: '3c096de209e06a1a8c52be7bda109ee8c891a42288c0a9db5495f9616dd13796',
      },
    ],
  );
});

test('an ID that is malformed, of another namespace, or not in registry spelling is refused', () => {
  for (const id of [
    'Mainnet:mainnet',
    'midnight:',
    'midnight:mainnet:extra',
    'ethereum:1',
    'mainnet',
    'midnight:Preview',
    `midnight:${'a'.repeat(33)}`,
  ]) {
    assert.throws(() => midnightChainId(id, { allowUnregistered: true }), RangeError, id);
  }
});

test('an unregistered name passes only in a local mode, and is never an alias of a registered one', () => {
  for (const name of ['undeployed', 'testnet', 'qanet']) {
    assert.throws(() => midnightChainId(`midnight:${name}`), RangeError);
    assert.equal(
      midnightChainId(`midnight:${name}`, { allowUnregistered: true }).genesisHash,
      undefined,
    );
  }
});
