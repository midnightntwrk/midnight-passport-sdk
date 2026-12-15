import assert from 'node:assert/strict';
import { test } from 'node:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  CancelledError,
  MetadataConflictError,
  MetadataTooLargeError,
  NetworkError,
  RateLimitedError,
} from '@midnight-ntwrk/mn-passport-core';
import {
  accountMetadataContract,
  createStubWaas,
  keyProviderContract,
  type ContractCase,
  type StubWaas,
} from '@midnight-ntwrk/mn-passport-dev';
import {
  WaasSignatureError,
  createWaasKeyProvider,
  createWaasMetadata,
} from '@midnight-ntwrk/mn-passport-adapter-waas';

const secretKey = new Uint8Array(32).fill(0x5a);
const challenge = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const stub = (metadata?: Record<string, unknown>): StubWaas =>
  createStubWaas(metadata === undefined ? { secretKey } : { secretKey, metadata });

const run = (label: string, cases: readonly ContractCase[]): void => {
  for (const c of cases) test(`${label}: ${c.name}`, () => c.run());
};

run(
  'waas key provider',
  keyProviderContract(async () => {
    const provider = stub();
    return {
      provider: createWaasKeyProvider(provider),
      dismissNextPrompt: () => provider.dismissNextPrompt(),
      hold: () => provider.holdNext(),
    };
  }),
);

run(
  'waas metadata',
  accountMetadataContract(async () => {
    const provider = stub();
    return {
      metadata: createWaasMetadata(provider),
      calls: () => provider.calls(),
      hold: () => provider.holdNext(),
    };
  }),
);

test('the signature is r and s over SHA-256 of the challenge, under publicKey', async () => {
  const keys = createWaasKeyProvider(stub());
  const authorization = await keys.sign(challenge);
  assert.ok(authorization.scheme === 'k256');
  const publicKey = Uint8Array.of(4, ...(await keys.publicKey()));
  assert.ok(
    secp256k1.verify(authorization.signature, sha256(challenge), publicKey, {
      prehash: false,
      lowS: false,
    }),
  );
});

test('sign refuses a signature from a key other than the wallet key', async () => {
  const other = createStubWaas({ secretKey: new Uint8Array(32).fill(0xa5) });
  const keys = createWaasKeyProvider({
    ...stub(),
    waas: {
      signRawMessage: (args) =>
        other.waas.signRawMessage({ ...args, walletAccount: other.walletAccount }),
    },
  });
  await assert.rejects(keys.sign(challenge), WaasSignatureError);
});

test('publicKey ignores a wrong v, and refuses a key that is not the wallet', async () => {
  const provider = stub();
  const flipV = createWaasKeyProvider({
    ...provider,
    waas: {
      signRawMessage: async (args) => {
        const { signature } = await provider.waas.signRawMessage(args);
        return { signature: signature.slice(0, -2) + (signature.endsWith('1b') ? '1c' : '1b') };
      },
    },
  });
  const expected = secp256k1.getPublicKey(secretKey, false).slice(1);
  assert.deepEqual(await flipV.publicKey(), expected);

  const other = createWaasKeyProvider({
    ...provider,
    walletAccount: { address: `0x${'11'.repeat(20)}` },
    waas: {
      signRawMessage: (args) =>
        provider.waas.signRawMessage({ ...args, walletAccount: provider.walletAccount }),
    },
  });
  await assert.rejects(other.publicKey(), WaasSignatureError);
});

test('HTTP 429 rejects with RateLimitedError; other failures keep no provider text', async () => {
  const provider = stub();
  const keys = createWaasKeyProvider(provider);
  const metadata = createWaasMetadata(provider);
  provider.rateLimitNext();
  await assert.rejects(keys.sign(challenge), RateLimitedError);
  const limitedWrite = createWaasMetadata({
    ...provider,
    updateUser: (params) => {
      provider.rateLimitNext();
      return provider.updateUser(params);
    },
  });
  await assert.rejects(limitedWrite.write('a', Uint8Array.of(1), undefined), RateLimitedError);
  assert.equal(provider.writes.length, 0);
  assert.equal(await metadata.read('a'), undefined);

  const leaky = createWaasMetadata({
    ...provider,
    refreshUser: () => Promise.reject(new Error('https://provider.test/?token=secret')),
  });
  const error = await leaky.read('a').catch((e: unknown) => e);
  assert.ok(error instanceof NetworkError);
  assert.ok(!error.message.includes('secret'));
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

test('a suspended provider write excludes other writers even after caller cancellation', async () => {
  const provider = stub();
  const started = gate();
  const resume = gate();
  const finished = gate();
  const slow = createWaasMetadata({
    ...provider,
    async updateUser(input) {
      started.open();
      await resume.wait;
      await provider.updateUser(input);
      finished.open();
    },
  });
  const other = createWaasMetadata(provider);
  const controller = new AbortController();
  const first = slow.write('a', Uint8Array.of(1), undefined, { signal: controller.signal });
  await started.wait;
  await assert.rejects(other.write('a', Uint8Array.of(2), undefined), MetadataConflictError);
  controller.abort();
  await assert.rejects(first, CancelledError);
  await assert.rejects(other.write('b', Uint8Array.of(2), undefined), MetadataConflictError);
  resume.open();
  await finished.wait;
  assert.equal((await other.read('a'))?.data[0], 1);
  await other.write('b', Uint8Array.of(2), undefined);
  assert.equal((await other.read('a'))?.data[0], 1);
});

test('conditional updates reject a stale snapshot even after the other device confirmed its write', async () => {
  for (const namespace of ['a', 'b']) {
    let metadata: Record<string, unknown> = {};
    const started = gate();
    const resume = gate();
    const device = (slow: boolean) =>
      createWaasMetadata({
        ...stub(),
        refreshUser: async () => ({ metadata }),
        async compareAndSetMetadata(expected, next) {
          if (slow) {
            started.open();
            await resume.wait;
          }
          if (metadata !== expected) return false;
          metadata = next;
          return true;
        },
      });
    const first = device(true).write('a', Uint8Array.of(1), undefined);
    await started.wait;
    const fast = device(false);
    const second = await fast.write(namespace, Uint8Array.of(2), undefined);
    resume.open();
    await assert.rejects(first, MetadataConflictError);
    assert.deepEqual(await fast.read(namespace), second);
  }
});

test('the whole provider object stays under its cap, and other keys stay', async () => {
  const full = stub({ other: 'x'.repeat(1100) });
  await assert.rejects(
    createWaasMetadata(full).write('a', new Uint8Array(256), undefined),
    MetadataTooLargeError,
  );
  assert.equal(full.writes.length, 0);

  const shared = stub({ other: 'kept' });
  await createWaasMetadata(shared).write('a', new Uint8Array(256), undefined);
  assert.equal((await shared.refreshUser()).metadata.other, 'kept');
});
