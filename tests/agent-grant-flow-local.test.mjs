import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkHeldGrant } from '../packages/agent/dist/index.js';
import { withdrawWithGrant } from '../packages/connect/dist/index.js';
import {
  be32,
  checkAgentGrantRequest,
  encodePaymentAddress,
  createSoftwareKeyProvider,
  fromHex,
  grantOriginHash,
  grantScopeArguments,
  jubjubDigestSign,
  jubjubWireKey,
  randomJubjubScalar,
  toHex,
} from '../packages/core/dist/index.js';
import { issueGrant } from '../packages/owner/dist/index.js';
import {
  GRANT_REQUEST_MAX_LIFETIME_SECONDS,
  PROTOCOL_VERSION,
  agentGrantLink,
  decodeGrantResponse,
  encodeGrantProof,
  encodeGrantRequest,
  encodeGrantResponse,
  grantRequestDigest,
  parseAgentGrantLink,
  readRequestedGrants,
  requestedGrantsJson,
  toBase64url,
} from '../packages/protocol/dist/index.js';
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
const ZERO = new Uint8Array(32);
const AUD = 'https://passport.example';
const random = (/** @type {number} */ n) => new Uint8Array(randomBytes(n));
const ascii = (/** @type {string} */ t) => Uint8Array.from(t, (c) => c.charCodeAt(0));

test(
  'two agents get grants by link; the owner revokes one, and the other still spends',
  { skip: localSkip(['MN_LOCAL_FUNDER_URL']), timeout: 3_600_000 },
  async () => {
    const local = await openLocal();
    const account = await birth(local);
    const { address } = account;
    await fundNight(local, address, 300n);
    const owner = () => ownerGrants(local, account).input;

    /** The agent side: its key signs the request, and the link carries it. */
    const agentAsks = (/** @type {string} */ label) => {
      const secretKey = be32(randomJubjubScalar(random));
      const now = Math.floor(Date.now() / 1000);
      const request = encodeGrantRequest({
        v: PROTOCOL_VERSION,
        chain: 'midnight:undeployed',
        aud: AUD,
        iat: now,
        exp: now + GRANT_REQUEST_MAX_LIFETIME_SECONDS,
        client_id: label,
        account: address,
        grantee: { scheme: 'schnorr_jubjub', pk: toHex(jubjubWireKey(secretKey)) },
        grants: [
          {
            slot: 0,
            scope: {
              operations: ['withdraw_unshielded'],
              read: false,
              bounds: {
                color: '00'.repeat(32),
                perCallCap: 100n,
                cap: 200n,
                maxCoinValue: 100n,
                expiresAt: now + 3600,
                recipient: null,
                caller: null,
              },
            },
          },
        ],
        nonce: toHex(random(32)),
      });
      const signature = jubjubDigestSign(secretKey, grantRequestDigest(request), random);
      const proof = encodeGrantProof({ type: 'signature', key_signature: toHex(signature) });
      return { label, secretKey, link: agentGrantLink(request, proof) };
    };

    /** The owner side: check the link, issue, and answer in the agent channel. */
    const ownerApproves = async (/** @type {string} */ link) => {
      const sent = parseAgentGrantLink(link) ?? assert.fail('the link does not read');
      const checked = checkAgentGrantRequest(
        sent.request,
        sent.proof,
        Math.floor(Date.now() / 1000),
      );
      assert.ok(checked.ok, checked.ok ? '' : checked.error);
      const { request } = checked;
      const [grant] = request.grants;
      assert.ok(grant);
      const wire = fromHex(request.grantee.pk) ?? assert.fail();
      // The owner takes the key big-endian, the wire is little-endian.
      const publicKey = Uint8Array.from([
        ...wire.subarray(0, 32).reverse(),
        ...wire.subarray(32).reverse(),
      ]);
      const issued = await issueGrant(owner(), {
        origin: request.client_id,
        grantee: { scheme: 'jubjub', publicKey },
        scope: grant.scope,
      });
      const [scope] = requestedGrantsJson([grant]);
      return encodeGrantResponse({
        v: PROTOCOL_VERSION,
        result: 'granted',
        chain: request.chain,
        account: address,
        records: [
          {
            grant_id: toHex(issued.grantId),
            scope_salt: toHex(issued.salt),
            scope: toBase64url(ascii(JSON.stringify(scope))),
          },
        ],
      });
    };

    /** The agent reads the answer into what it holds to spend. */
    const agentHolds = (
      /** @type {ReturnType<typeof agentAsks>} */ agent,
      /** @type {string} */ answer,
    ) => {
      const decoded = decodeGrantResponse(answer);
      assert.ok(decoded.ok && 'records' in decoded.response);
      const [record] = decoded.response.records;
      assert.ok(record);
      const grants = readRequestedGrants([
        JSON.parse(Buffer.from(record.scope, 'base64url').toString('ascii')),
      ]);
      assert.ok(typeof grants !== 'string' && grants[0]);
      const grant = {
        address: decoded.response.account,
        grantId: fromHex(record.grant_id) ?? assert.fail(),
        originHash: grantOriginHash(agent.label),
        slot: 0,
        opening: {
          salt: fromHex(record.scope_salt) ?? assert.fail(),
          scope: grantScopeArguments(grants[0].scope, { rpIdHash: ZERO, readPkHash: ZERO }),
          spent: 0n,
        },
      };
      const key = createSoftwareKeyProvider({ scheme: 'jubjub', secretKey: agent.secretKey });
      const spend = async (/** @type {bigint} */ amount) => {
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
            timeoutMs: 300_000,
          },
          {
            color: NIGHT,
            amount,
            recipient: encodePaymentAddress(
              { kind: 'unshielded', address: random(32) },
              NETWORK_ID,
            ),
          },
        );
        grant.opening = done.grant.opening;
        return done.status.result;
      };
      const check = async () => {
        const answer = await checkHeldGrant(
          { ledger: local.acc.ledger, indexer: local.indexer },
          grant,
          {
            operation: 'withdraw_unshielded',
            color: ZERO,
            amount: 10n,
            recipient: random(32),
          },
        );
        return answer.ok ? 'go' : answer.reason;
      };
      return { grant, spend, check };
    };

    const a = agentAsks('self:agent-a');
    const b = agentAsks('self:agent-b');
    const heldA = agentHolds(a, await ownerApproves(a.link));
    const heldB = agentHolds(b, await ownerApproves(b.link));
    assert.equal(await heldA.check(), 'go');
    assert.equal(await heldA.spend(100n), 'succeeded');
    await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 200n);

    await owner().sender.send(
      async (o) => {
        const built = await owner().build(
          { circuit: 'revoke_grant', grantId: heldA.grant.grantId },
          o,
        );
        return local.prover.prove(built.transaction, [built.circuit], o);
      },
      { account: address, until: 'final', timeoutMs: 300_000 },
    );
    for (let end = Date.now() + 120_000; (await heldA.check()) !== 'revoked'; await sleep(500)) {
      assert.ok(Date.now() < end, 'the check never said revoked');
    }

    assert.equal(await heldB.check(), 'go');
    assert.equal(await heldB.spend(10n), 'succeeded');
    await indexed(local, address, (s) => s.unshielded_balances.lookup(NIGHT) === 190n);
    account.kernel.dispose();
  },
);
