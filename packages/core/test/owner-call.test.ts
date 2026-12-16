import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractOperation, ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import { MANIFEST_FILE, openAccArtifact } from '@midnight-ntwrk/mn-passport-contract';
import { StaleNonceError, type CallInputs } from '@midnight-ntwrk/mn-passport-core';
import {
  AccountMissingError,
  CircuitNotDeployedError,
  buildOwnerCall,
  type OwnerCallInput,
} from '@midnight-ntwrk/mn-passport-core/chain';

const MANIFEST = new URL('../../contract/generated/passport-manifest.json', import.meta.url);
const artifact = await openAccArtifact(async (path) => {
  assert.equal(path, MANIFEST_FILE, 'a refusal reads only the manifest');
  return new Uint8Array(await readFile(MANIFEST));
});
const block = { height: 1, hash: '00'.repeat(32) };
const call = {
  circuit: 'withdraw_unshielded',
  color: new Uint8Array(32),
  amount: 5n,
  recipient: { kind: 'unshielded', address: new Uint8Array(32).fill(4) },
} as const;

const input = (inputs: CallInputs | undefined, prompts: string[]): OwnerCallInput => ({
  artifact,
  contract: class {
    readonly used: never = assert.fail('the module must not be used');
  },
  ledger: () => assert.fail('the ledger must not be decoded'),
  indexer: { callInputs: () => Promise.resolve(inputs) },
  address: 'ab'.repeat(32),
  signer: {
    arm: 'p256',
    publicKey: new Uint8Array(64),
    authorize: () => Promise.resolve(void prompts.push('prompt')),
  },
  networkId: 'undeployed',
  ttlSeconds: 60,
});

test('a missing account or circuit is refused before the prompt', async () => {
  const prompts: string[] = [];
  await assert.rejects(buildOwnerCall(input(undefined, prompts), call), AccountMissingError);
  const empty = new ContractState().serialize();
  await assert.rejects(
    buildOwnerCall(
      input(
        {
          state: { address: 'ab'.repeat(32), bytes: empty, block },
          ledgerParameters: new Uint8Array(),
          zswapChainState: new Uint8Array(),
          block,
        },
        prompts,
      ),
      call,
    ),
    (e: unknown) =>
      e instanceof CircuitNotDeployedError && e.circuit === 'withdraw_unshielded_with_p256',
  );
  assert.deepEqual(prompts, []);
});

const dir = process.env.ACC_ARTIFACT_DIR;

test(
  'an auth_nonce that moves during the prompt is refused before the build',
  { skip: !dir && 'set ACC_ARTIFACT_DIR to a compiled ACC directory' },
  async () => {
    const full = await openAccArtifact(async (path) =>
      path === MANIFEST_FILE
        ? new Uint8Array(await readFile(MANIFEST))
        : new Uint8Array(await readFile(join(dir ?? '', path))),
    );
    const state = new ContractState();
    const op = new ContractOperation();
    op.verifierKey = await full.read('keys/withdraw_unshielded_with_p256.verifier');
    state.setOperation('withdraw_unshielded_with_p256', op);
    const inputs = {
      state: { address: 'ab'.repeat(32), bytes: state.serialize(), block },
      ledgerParameters: new Uint8Array(),
      zswapChainState: new Uint8Array(),
      block,
    };
    // Another device signs while this one prompts, so the second read shows the next nonce.
    let reads = 0n;
    const ledger = () => ({
      enc_key: new Uint8Array(32),
      auth_nonce: reads++,
      inbox_count: 0n,
      inbox: { member: () => false, lookup: () => new Uint8Array() },
      device_epoch: 0n,
      devices: { member: () => true },
    });
    const prompts: string[] = [];
    await assert.rejects(
      buildOwnerCall({ ...input(inputs, prompts), artifact: full, ledger }, call),
      (e: unknown) => e instanceof StaleNonceError && e.signed === 0n && e.current === 1n,
    );
    assert.deepEqual(prompts, ['prompt']);
  },
);
