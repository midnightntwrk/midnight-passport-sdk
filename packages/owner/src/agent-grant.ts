import { swapPointEndian, toHex, type CallOptions } from '@midnight-ntwrk/mn-passport-core';
import {
  agentGrantResponse,
  isAgentClientId,
  type AgentGrantRequest,
} from '@midnight-ntwrk/mn-passport-protocol';
import { fromHex } from './bytes.js';
import { issueGrant, type GrantIssue, type GrantsInput, type IssuedGrant } from './grant.js';

export interface AgentGrantApproval {
  /** A request that `checkAgentGrantRequest` passed. */
  readonly request: AgentGrantRequest;
  /** The owner's own `self:` label, for a `self:` request only. */
  readonly label?: string;
}

export interface IssuedAgentGrant {
  readonly issued: IssuedGrant;
  /** The text to give back over the channel that brought the request. */
  readonly answer: string;
}

/**
 * The issue of an approved agent request, for `grantsToReplace` before the prompt. Throws
 * `RangeError` for a label the owner may not set, or a request with more than one grant.
 */
export function agentGrantIssue({ request, label }: AgentGrantApproval): GrantIssue {
  const origin = label ?? request.client_id;
  if (
    origin !== request.client_id &&
    // An `rdns:` or `mais:` label names a service, and an issue replaces the live grant of its label.
    !(
      request.client_id.startsWith('self:') &&
      origin.startsWith('self:') &&
      isAgentClientId(origin)
    )
  ) {
    throw new RangeError('The owner may rename a self: request only, to a self: label.');
  }
  const [grant, ...more] = request.grants;
  if (grant?.slot !== 0 || more.length > 0) {
    throw new RangeError('An agent grant has one grant, in slot 0.');
  }
  return {
    origin,
    grantee: { scheme: 'jubjub', publicKey: swapPointEndian(fromHex(request.grantee.pk)) },
    scope: grant.scope,
  };
}

/**
 * Issues the grant of an approved agent request, as `issueGrant` does, and gives the answer with
 * the final label. Throws `RangeError` before any prompt when the request names another account.
 * The caller still checks `aud`, `chain`, and `nonce` replay.
 */
export async function issueAgentGrant(
  input: GrantsInput,
  approval: AgentGrantApproval,
  options: CallOptions = {},
): Promise<IssuedAgentGrant> {
  const { request } = approval;
  const issue = agentGrantIssue(approval);
  if (request.account !== undefined && request.account !== input.address) {
    throw new RangeError('The request names another account.');
  }
  const issued = await issueGrant(input, issue, options);
  const answer = agentGrantResponse({
    result: 'granted',
    chain: request.chain,
    account: input.address,
    client_id: issue.origin,
    grant_id: toHex(issued.grantId),
    scope_salt: toHex(issued.salt),
    grant: { slot: 0, scope: issue.scope },
  });
  return { issued, answer };
}
