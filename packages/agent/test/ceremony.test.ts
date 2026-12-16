import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ContractState } from '@midnightntwrk/midnight-js-protocol/v9/compact-runtime';
import {
  GrantAnswerError,
  be32,
  createSoftwareKeyProvider,
  decodeAgentState,
  encodeAgentState,
  randomJubjubScalar,
  receiveAgentGrant,
  requestAgentGrant,
  type GrantScope,
} from '@midnight-ntwrk/mn-passport-agent';
import {
  checkAgentGrantRequest,
  fromHex,
  grantOriginHash,
  grantScopeArguments,
  toHex,
} from '@midnight-ntwrk/mn-passport-core';
import {
  createStubChain,
  createStubGrantModule,
  createStubIndexer,
} from '@midnight-ntwrk/mn-passport-dev';
import { agentGrantResponse, parseAgentGrantLink } from '@midnight-ntwrk/mn-passport-protocol';

const ACCOUNT = 'ac'.repeat(32);
const NOW = 1_790_000_000;
const random = (n: number) => new Uint8Array(randomBytes(n));
const scope: GrantScope = {
  operations: ['withdraw_unshielded'],
  read: false,
  bounds: {
    color: '00'.repeat(32),
    perCallCap: 100n,
    cap: 1000n,
    maxCoinValue: 100n,
    expiresAt: null,
    recipient: null,
    caller: null,
  },
};

const module = createStubGrantModule();
const chain = createStubChain();
chain.setContract(ACCOUNT, new ContractState().serialize());
const input = { module, indexer: createStubIndexer(chain) };

async function asks(label = 'rdns:com.example.bot') {
  const key = createSoftwareKeyProvider({
    scheme: 'jubjub',
    secretKey: be32(randomJubjubScalar(random)),
  });
  const ask = await requestAgentGrant({
    key,
    label,
    authorizer: 'https://passport.example',
    chain: 'midnight:undeployed',
    account: ACCOUNT,
    scope,
    now: NOW,
    randomBytes: random,
  });
  return { key, ...ask };
}

/** The answer for the key in `link`, under `label`. */
function answerFor(link: string, label: string, clientId?: string) {
  const sent = parseAgentGrantLink(link) ?? assert.fail('no link');
  const checked = checkAgentGrantRequest(sent.request, sent.proof, NOW);
  assert.ok(checked.ok, checked.ok ? '' : checked.error);
  const wire = fromHex(checked.request.grantee.pk) ?? assert.fail();
  const le = (b: Uint8Array) => b.reduceRight((v, x) => (v << 8n) | BigInt(x), 0n);
  const grantId = module.pureCircuits.derive_grant_id_with_jubjub(
    { bytes: fromHex(ACCOUNT) ?? assert.fail() },
    { x: le(wire.subarray(0, 32)), y: le(wire.subarray(32)) },
    grantOriginHash(label),
    0n,
  );
  return agentGrantResponse({
    result: 'granted',
    chain: 'midnight:undeployed',
    account: ACCOUNT,
    ...(clientId === undefined ? {} : { client_id: clientId }),
    grant_id: toHex(grantId),
    scope_salt: '05'.repeat(32),
    grant: { slot: 0, scope },
  });
}

const reasonOf = async (request: string, answer: string) => {
  try {
    await receiveAgentGrant(input, request, answer);
  } catch (error) {
    if (error instanceof GrantAnswerError) return error.reason;
    throw error;
  }
  return 'accepted';
};

test('the agent checks the grant id against its own key and the final label', async () => {
  const label = 'self:bot';
  const mine = await asks(label);
  const other = await asks(label);
  // `not-indexed` comes after the grant id check: the id matched.
  assert.equal(await reasonOf(mine.request, answerFor(mine.link, label)), 'not-indexed');
  assert.equal(await reasonOf(mine.request, answerFor(other.link, label)), 'grant-id');
  // The owner changed the label, so the grant id is under the new one.
  const relabeled = answerFor(mine.link, 'self:my-bot', 'self:my-bot');
  assert.equal(await reasonOf(mine.request, relabeled), 'not-indexed');
  const registered = await asks('rdns:com.example.bot');
  for (const [ask, replacement] of [
    [registered, label],
    [mine, 'mais:other'],
  ] as const) {
    assert.equal(
      await reasonOf(ask.request, answerFor(ask.link, replacement, replacement)),
      'answer',
    );
  }
  const unsaid = answerFor(mine.link, 'self:my-bot');
  assert.equal(await reasonOf(mine.request, unsaid), 'grant-id');
});

test('a denied answer comes back as such, and an answer for a browser is malformed', async () => {
  const { request } = await asks();
  const denied = agentGrantResponse({ result: 'denied', error: 'access_denied' });
  assert.deepEqual(await receiveAgentGrant(input, request, denied), {
    result: 'denied',
    error: 'access_denied',
  });
  const browser = `${denied}&state=${'s'.repeat(22)}`;
  assert.equal(await reasonOf(request, browser), 'malformed');
});

test('the state reads back with the key, the request, and the spent and pending totals', async () => {
  const { request } = await asks();
  const secretKey = be32(randomJubjubScalar(random));
  const zero = new Uint8Array(32);
  const grant = {
    address: ACCOUNT,
    grantId: random(32),
    originHash: grantOriginHash('self:bot'),
    slot: 0,
    opening: {
      salt: random(32),
      scope: grantScopeArguments(scope, { rpIdHash: zero, readPkHash: zero }),
      spent: 2n ** 100n + 7n,
    },
    scope,
  };
  const state = { secretKey, request, grant };
  assert.deepEqual(decodeAgentState(encodeAgentState(state)), state);
  assert.deepEqual(decodeAgentState(encodeAgentState({ request })), { request });
  // A reload during a spend must keep the total that the sent call may have made final.
  const withdrawal = { id: 'ab'.repeat(16), attempts: [{ id: 'cd'.repeat(33), deadline: 12_345 }] };
  const sending = { ...state, grant: { ...grant, withdrawal, pending: [2n ** 100n + 9n] } };
  assert.deepEqual(decodeAgentState(encodeAgentState(sending)), sending);
  const text = encodeAgentState(state);
  for (const bad of [
    '',
    '{',
    text.replace('"v":1', '"v":2'),
    text.replace(/"spent":"\d+"/, '"spent":"-1"'),
    encodeAgentState(sending).replace('"deadline":12345', '"deadline":-1'),
    encodeAgentState(sending).replace(/"pending":\["\d+"\]/, '"pending":[9]'),
  ]) {
    assert.equal(decodeAgentState(bad), undefined, bad);
  }
});
