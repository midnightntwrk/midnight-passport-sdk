import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  IndexerUnreachableError,
  NameRefusedError,
  NamesUnreachableError,
  type ContractState as State,
} from '@midnight-ntwrk/mn-passport-core';
import { resolveAccount } from '@midnight-ntwrk/mn-passport-core/chain';

const ADDRESS = 'ac'.repeat(32);
const block = { height: 1, hash: '00'.repeat(32) };

function input(contractState: () => Promise<State | undefined>) {
  return {
    names: { resolve: async () => ADDRESS },
    indexer: { contractState },
    readFor: () => async () => {
      throw new Error('no build table in this test');
    },
  };
}

test('a name whose target has no contract on chain is refused as no account', async () => {
  await assert.rejects(
    resolveAccount(
      input(async () => undefined),
      'a.passport.night',
    ),
    (e) => e instanceof NameRefusedError && e.reason === 'no-account',
  );
});

test('an unreachable indexer is unreachable, never a refusal', async () => {
  await assert.rejects(
    resolveAccount(
      input(async () => {
        throw new IndexerUnreachableError('network');
      }),
      'a.passport.night',
    ),
    NamesUnreachableError,
  );
});

test('a contract that is not an account of a known build is refused', async () => {
  const manifest = new Uint8Array(
    await readFile(new URL('../../contract/generated/passport-manifest.json', import.meta.url)),
  );
  // A contract with no circuit is the simplest one that matches no build.
  const state = new ContractState();
  const refused = (e: unknown) => e instanceof NameRefusedError && e.reason === 'unknown-build';
  for (const bytes of [state.serialize(), new Uint8Array([1, 2, 3])]) {
    await assert.rejects(
      resolveAccount(
        {
          ...input(async () => ({ address: ADDRESS, bytes, block })),
          readFor: () => async () => manifest,
        },
        'a.passport.night',
      ),
      refused,
    );
  }
});
