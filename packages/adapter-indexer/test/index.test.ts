import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the entry exports createIndexer only, and an indexer has only the seam methods', async () => {
  const entry = await import('@midnight-ntwrk/mn-passport-adapter-indexer');
  assert.deepEqual(Object.keys(entry), ['createIndexer']);
  const indexer = entry.createIndexer({
    indexerUrl: 'https://indexer.test/graphql',
    http: () => Promise.reject(new Error('no request expected')),
  });
  assert.deepEqual(Object.keys(indexer).sort(), [
    'callInputs',
    'contractActions',
    'contractState',
    'latestBlockTime',
    'ledgerParameters',
    'transaction',
    'unshieldedOutputs',
    'watchContract',
    'watchTransaction',
    'zswapEvents',
  ]);
});

test('createIndexer checks each URL option with the core rule', async () => {
  const { createIndexer } = await import('@midnight-ntwrk/mn-passport-adapter-indexer');
  const http = () => Promise.reject(new Error('no request expected'));
  const base = { indexerUrl: 'https://indexer.test/graphql', http };
  for (const options of [
    { ...base, indexerUrl: 'https://indexer.test/graphql?apikey=k' },
    { ...base, nodeUrl: 'http://node.test' },
    // An `https:` URL passes the HTTP rule, so only the socket rule refuses it.
    { ...base, indexerWsUrl: 'https://indexer.test/ws' },
  ]) {
    assert.throws(() => createIndexer(options), TypeError, JSON.stringify(options));
  }
  assert.doesNotThrow(() =>
    createIndexer({
      indexerUrl: 'http://127.0.0.1:8088/api/v4/graphql',
      indexerWsUrl: 'ws://127.0.0.1:8088/api/v4/graphql/ws',
      nodeUrl: 'http://localhost:9944',
      http,
    }),
  );
});
