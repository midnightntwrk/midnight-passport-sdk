import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadRecord } from '@midnight-ntwrk/mn-passport-owner';
import { memoryStore } from './fake-chain.js';

test('a stored record that is changed or holds another address is refused', async () => {
  const store = memoryStore();
  const address = 'ab'.repeat(32);
  await store.set(`deploy:${address}`, Buffer.from('{"version":1}'));
  await assert.rejects(loadRecord(store, address), { code: 'DEPLOY_RECORD_INVALID' });
  await store.set(`deploy:${address}`, Buffer.from('not json'));
  await assert.rejects(loadRecord(store, address), { code: 'DEPLOY_RECORD_INVALID' });
  assert.equal(await loadRecord(store, 'cd'.repeat(32)), undefined);
});

test('a record reads as itself, and a mode 0 record of version 1 is refused', async () => {
  const address = 'ab'.repeat(32);
  const wrapped = { publicKey: '01', wrap: '02' };
  const record = {
    version: 2,
    networkId: 'undeployed',
    address,
    deploy: '00',
    plan: { waveOne: [], updates: [] },
    authority: wrapped,
    viewing: wrapped,
    network: '07',
    boot: '08',
    policy: { rpIdHash: '06', origin: 'https://a.test' },
    deviceKey: 'birth:09',
    temporary: wrapped,
  };
  const store = memoryStore();
  const load = async (value: object) => {
    await store.set(`deploy:${address}`, Buffer.from(JSON.stringify(value)));
    return loadRecord(store, address);
  };
  assert.deepEqual(await load(record), record);
  const v1 = {
    ...record,
    version: 1,
    salt: '03',
    passkey: { credentialId: '04', publicKey: '05', rpIdHash: '06', origin: 'https://a.test' },
  };
  await assert.rejects(load(v1), { code: 'DEPLOY_RECORD_INVALID' });
});
