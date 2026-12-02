import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CostModel, Proof, Transaction } from '@midnightntwrk/ledger-v9';
import {
  remoteProver,
  type RemoteProverOptions,
} from '@midnight-ntwrk/mn-passport-adapter-prover-remote';
import { UpstreamError } from '@midnight-ntwrk/mn-passport-core';
import { createStubPlatform, type HttpHandler } from '@midnight-ntwrk/mn-passport-dev';
import { consent } from './consent.js';
import { fakeService, oneCall, verifierKey } from './one-call.js';

const prover = () =>
  remoteProver({
    url: 'https://prover.example',
    platform: createStubPlatform(),
    verifierKey: async () => verifierKey,
    consent: consent(),
  });

test('bytes that are not an unproven transaction reject as input', async () => {
  await assert.rejects(prover().prove({ stage: 'unproven', bytes: Uint8Array.of(1, 2, 3) }, []), {
    _tag: 'ProverRejectedError',
    reason: 'input',
    status: undefined,
  });
});

test('the factory refuses a bad URL with TypeError and a bad default timeout with RangeError', () => {
  const make = (url: string, defaultTimeoutMs?: number) => () =>
    remoteProver({
      url,
      platform: createStubPlatform(),
      verifierKey: async () => verifierKey,
      consent: consent(),
      ...(defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs }),
    });
  assert.throws(make('http://prover.example'), TypeError);
  assert.throws(make('https://prover.example/?apikey=k'), TypeError);
  assert.throws(make('https://prover.example', Infinity), RangeError);
  assert.doesNotThrow(make('https://prover.example', 1000));
});

test('the factory refuses a call without consent, so no unwrapped remote prover exists', () => {
  const options = {
    url: 'https://prover.example',
    platform: createStubPlatform(),
    verifierKey: async () => verifierKey,
  };
  assert.throws(() => remoteProver(options as unknown as RemoteProverOptions), TypeError);
});

function recorded(answer: HttpHandler = fakeService, key: Uint8Array = verifierKey) {
  const platform = createStubPlatform({ http: answer });
  let keyFetches = 0;
  const prover = remoteProver({
    url: 'https://prover.example',
    platform,
    verifierKey: async () => (keyFetches++, key),
    credential: async () => 'token',
    consent: consent(),
  });
  return { prover, requests: platform.requests, keyFetches: () => keyFetches };
}

test('a contract call is checked and proven through the service with the credential', async () => {
  const { bytes, location } = oneCall();
  // The ledger itself gives the preimages and the binding input of this call.
  const expected: [string, Uint8Array, bigint | undefined][] = [];
  await Transaction.deserialize('signature', 'pre-proof', 'pre-binding', bytes).prove(
    {
      check: async (preimage) => (expected.push(['check', preimage, undefined]), []),
      lookupKey: async () => ({ proverKey: new Uint8Array(), verifierKey, ir: new Uint8Array() }),
      prove: async (preimage, _location, binding) => {
        expected.push(['prove', preimage, binding]);
        return new Proof('0100').serialize();
      },
    },
    CostModel.initialCostModel(),
  );
  const { prover, requests, keyFetches } = recorded();
  const proven = await prover.prove({ stage: 'unproven', bytes }, ['owner_call']);
  assert.ok(Transaction.deserialize('signature', 'proof', 'pre-binding', proven.bytes));
  // The check, the key lookup, and the proof share one fetch of the verifier key.
  assert.equal(keyFetches(), 1);
  const key = encodeURIComponent(location);
  assert.deepEqual(
    requests.map((request) => [request.url, request.body]),
    expected.map(([route, preimage, binding]) => [
      `https://prover.example/${route}?key=${key}${binding === undefined ? '' : `&binding=${binding}`}`,
      preimage,
    ]),
  );
  for (const request of requests) {
    assert.equal(request.headers?.authorization, 'Bearer token');
    // The call closes when it settles, so no request stays in flight.
    assert.equal(request.signal?.aborted, true);
  }
});

test('a typed rejection of the service reaches the caller through the ledger', async () => {
  const { prover } = recorded(async (request) =>
    request.url.includes('/prove?')
      ? { status: 404, headers: {}, body: new Uint8Array() }
      : fakeService(request),
  );
  await assert.rejects(
    prover.prove({ stage: 'unproven', bytes: oneCall().bytes }, ['owner_call']),
    {
      _tag: 'ProverRejectedError',
      reason: 'unknown-key',
      status: 404,
    },
  );
});

// The first pass runs before any call to `keepCauses`, so it checks the default.
test('an upstream error of the prover keeps its cause only when the app asks', async (t) => {
  t.after(() => UpstreamError.keepCauses(false));
  const unreadable: HttpHandler = async (request) =>
    request.url.includes('/check?')
      ? { status: 200, headers: {}, body: Uint8Array.of(1, 2, 3) }
      : fakeService(request);
  for (const keep of [false, true]) {
    if (keep) UpstreamError.keepCauses(true);
    const platform = createStubPlatform();
    const cause = new Error('no WASM');
    platform.loadFails(cause);
    const failed = remoteProver({
      url: 'https://prover.example',
      platform,
      verifierKey: async () => verifierKey,
      consent: consent(),
    });
    const load = await failed
      .prove({ stage: 'unproven', bytes: oneCall().bytes }, ['owner_call'])
      .catch((error: unknown) => error);
    assert.ok(load instanceof UpstreamError);
    assert.equal(UpstreamError.causeOf(load), keep ? cause : undefined);

    const { prover } = recorded(unreadable);
    const check = await prover
      .prove({ stage: 'unproven', bytes: oneCall().bytes }, ['owner_call'])
      .catch((error: unknown) => error);
    assert.ok(check instanceof UpstreamError && check.sourceTag === 'parseCheckResult');
    assert.equal(UpstreamError.causeOf(check) !== undefined, keep);
  }
});

test('an undeclared call, a false label, or a wrong verifier key sends no request', async () => {
  const cases = [
    [oneCall({ entryPoint: 'other' }), verifierKey, 'undeclared-circuit'],
    [oneCall({ also: 'other' }), verifierKey, 'undeclared-circuit'],
    [oneCall({ label: () => 'midnight/x' }), verifierKey, 'input'],
    [oneCall({ label: () => 'midnight/zswap/spend' }), verifierKey, 'input'],
    [
      oneCall({ label: () => `contract:${'ef'.repeat(32)}/owner_call?vk=${'0'.repeat(64)}` }),
      verifierKey,
      'undeclared-circuit',
    ],
    [oneCall(), Uint8Array.of(8), 'verifier-key-mismatch'],
  ] as const;
  for (const [{ bytes }, key, reason] of cases) {
    const { prover, requests } = recorded(fakeService, key);
    await assert.rejects(prover.prove({ stage: 'unproven', bytes }, ['owner_call']), { reason });
    assert.deepEqual(requests, [], reason);
  }
});

test('a rejection of the verifierKey callback reaches the caller unchanged', async () => {
  const failure = new Error('artifact missing');
  const prover = remoteProver({
    url: 'https://prover.example',
    platform: createStubPlatform({ http: fakeService }),
    verifierKey: () => Promise.reject(failure),
    consent: consent(),
  });
  await assert.rejects(
    prover.prove({ stage: 'unproven', bytes: oneCall().bytes }, ['owner_call']),
    (error: unknown) => error === failure,
  );
});
