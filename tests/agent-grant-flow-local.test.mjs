import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  be32,
  checkHeldGrant,
  createSoftwareKeyProvider,
  decodeAgentState,
  describeGrantScope,
  encodeAgentState,
  randomJubjubScalar,
  receiveAgentGrant,
  requestAgentGrant,
  withdrawWithGrant,
} from '../packages/agent/dist/index.js';
import {
  checkAgentGrantRequest,
  encodePaymentAddress,
  toHex,
} from '../packages/core/dist/index.js';
import {
  agentGrantIssue,
  grantsToReplace,
  issueAgentGrant,
  memoryNonces,
} from '../packages/owner/dist/index.js';
import { parseAgentGrantLink } from '../packages/protocol/dist/index.js';
import {
  NETWORK_ID,
  birth,
  fundNight,
  indexed,
  localSkip,
  openLocal,
  ownerGrants,
} from './local-node.mjs';

const NIGHT = new Uint8Array(32);
const now = () => Math.floor(Date.now() / 1000);
const AUD = 'https://passport.example';
const random = (/** @type {number} */ n) => new Uint8Array(randomBytes(n));

test(
  'agents get grants by link; a relabel keeps both, and a revoke of one leaves the other',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 3_600_000 },
  async (t) => {
    const local = await openLocal();
    const account = await birth(local);
    const { address } = account;
    await fundNight(local, address, 300n);
    const owner = () => ownerGrants(local, account).input;
    const nonces = memoryNonces();
    const approver = () => ({ ...owner(), authorizer: AUD, chain: 'midnight:undeployed', nonces });
    const destination = random(32);
    const recipient = encodePaymentAddress(
      { kind: 'unshielded', address: destination },
      NETWORK_ID,
    );

    /** The agent side. Its state goes through text, as if each step were a new process. */
    const agentAsks = async (/** @type {string} */ label) => {
      const secretKey = be32(randomJubjubScalar(random));
      const key = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey });
      const ask = await requestAgentGrant({
        key,
        label,
        authorizer: AUD,
        chain: 'midnight:undeployed',
        account: address,
        scope: {
          operations: ['withdraw_unshielded'],
          read: false,
          bounds: {
            color: '00'.repeat(32),
            perCallCap: 100n,
            cap: 200n,
            maxCoinValue: 100n,
            expiresAt: now() + 3600,
            recipient: { kind: 'user', value: toHex(destination) },
            caller: null,
          },
        },
        now: now(),
        randomBytes: random,
      });
      return { link: ask.link, state: encodeAgentState({ secretKey, request: ask.request }) };
    };

    /** The owner side: check the link, then name what the issue replaces before the tap. */
    const ownerReads = (/** @type {string} */ link) => {
      const sent = parseAgentGrantLink(link) ?? assert.fail('the link does not read');
      const checked = checkAgentGrantRequest(sent.request, sent.proof, now());
      assert.ok(checked.ok, checked.ok ? '' : checked.error);
      return checked.request;
    };
    const replaces = async (
      /** @type {import('../packages/owner/dist/index.js').AgentGrantApproval} */ approval,
    ) => (await grantsToReplace(owner(), agentGrantIssue(approval))).map(toHex);

    /** The agent reads the answer in a new process, and keeps the grant to spend. */
    const agentHolds = async (/** @type {string} */ text, /** @type {string} */ answer) => {
      const state = decodeAgentState(text) ?? assert.fail('the state does not read');
      const { secretKey, request } = state;
      assert.ok(secretKey && request);
      const got = await receiveAgentGrant(
        { module: local.acc, indexer: local.indexer },
        request,
        answer,
      );
      assert.equal(got.result, 'granted');
      for (const line of describeGrantScope(got.grant.scope, { timeZone: 'UTC' }))
        t.diagnostic(line);
      const saved = decodeAgentState(encodeAgentState({ secretKey, grant: got.grant }));
      let grant = saved?.grant ?? assert.fail();
      const key = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey });
      /** @typedef {import('../packages/agent/dist/index.js').UnshieldedGrantSpend} Payment */
      const spend = async (/** @type {Payment} */ payment) => {
        const done = await withdrawWithGrant(
          {
            artifact: local.artifact,
            contract: local.acc.Contract,
            ledger: local.acc.ledger,
            indexer: local.indexer,
            networkId: NETWORK_ID,
            ttlSeconds: 1200,
            key,
            grant,
            prover: local.prover,
            sender: local.sender,
            onSending: async (sending) => {
              grant = sending;
            },
            timeoutMs: 300_000,
          },
          payment,
        );
        grant = done.grant;
        return done.status.result;
      };
      const check = async (/** @type {Payment} */ payment) => {
        /** @type {import('../packages/agent/dist/index.js').HeldGrantPaymentCheckInput} */
        const input = { ledger: local.acc.ledger, indexer: local.indexer, networkId: NETWORK_ID };
        const answer = await checkHeldGrant(input, grant, payment);
        return answer.ok ? 'go' : answer.reason;
      };
      return { identity: got.identity, grant: () => grant, spend, check };
    };

    const a = await agentAsks('self:agent-a');
    const b = await agentAsks('self:agent-b');
    const approved = async (
      /** @type {Awaited<ReturnType<typeof agentAsks>>} */ agent,
      /** @type {string | undefined} */ label,
    ) => {
      const request = ownerReads(agent.link);
      const approval = label === undefined ? { request } : { request, label };
      return { approval, issued: await issueAgentGrant(approver(), approval) };
    };
    const issuedA = await approved(a, undefined);
    const heldA = await agentHolds(a.state, issuedA.issued.answer);
    await assert.rejects(issueAgentGrant(approver(), issuedA.approval), { reason: 'used' });
    const issuedB = await approved(b, undefined);
    const heldB = await agentHolds(b.state, issuedB.issued.answer);
    const payment = { color: NIGHT, amount: 100n, recipient };
    assert.equal(await heldA.check(payment), 'go');
    assert.equal(await heldA.spend(payment), 'succeeded');
    await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 200n);

    // A third agent asks with B's label: the owner sees the replace and sets its own label.
    const c = await agentAsks('self:agent-b');
    const requestC = ownerReads(c.link);
    const idB = toHex(heldB.grant().grantId);
    assert.deepEqual(await replaces({ request: requestC }), [idB]);
    assert.deepEqual(await replaces({ request: requestC, label: 'self:agent-c' }), []);
    const issuedC = await issueAgentGrant(approver(), { request: requestC, label: 'self:agent-c' });
    assert.deepEqual(issuedC.issued.revoked, []);
    const heldC = await agentHolds(c.state, issuedC.answer);
    assert.equal(await heldC.check(payment), 'go');

    await owner().sender.send(
      async (o) => {
        const built = await owner().build(
          { circuit: 'revoke_grant', grantId: heldA.grant().grantId },
          o,
        );
        return local.prover.prove(built.transaction, [built.circuit], o);
      },
      { account: address, until: 'final', timeoutMs: 300_000 },
    );
    for (
      let end = Date.now() + 120_000;
      (await heldA.check(payment)) !== 'revoked';
      await sleep(500)
    ) {
      assert.ok(Date.now() < end, 'the check never said revoked');
    }

    // A new key for the same service replaces its grant. The old agent must stop.
    const next = await agentAsks('self:agent-c');
    const renewed = await approved(next, undefined);
    const replacement = await agentHolds(next.state, renewed.issued.answer);
    assert.deepEqual(replacement.identity, heldC.identity);
    assert.notDeepEqual(replacement.identity, heldB.identity);
    assert.notDeepEqual(replacement.grant().grantId, heldC.grant().grantId);
    assert.equal(await heldC.check(payment), 'revoked');
    assert.equal(await replacement.check(payment), 'go');

    const smaller = { ...payment, amount: 10n };
    assert.equal(await heldB.check(smaller), 'go');
    assert.equal(await heldB.spend(smaller), 'succeeded');
    await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 190n);
    account.kernel.dispose();
  },
);
