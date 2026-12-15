import {
  PassportError,
  swapPointEndian,
  toHex,
  type CallOptions,
} from '@midnight-ntwrk/mn-passport-core';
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

export interface UsedNonces {
  used(nonce: string): Promise<boolean>;
  /** Keeps `nonce` at least until `exp`, in UNIX seconds. */
  mark(nonce: string, exp: number): Promise<void>;
}

/** Forgets a nonce after its `exp`, at the next `mark`. `now` gives UNIX seconds. */
export function memoryNonces(now: () => number = () => Date.now() / 1000): UsedNonces {
  const kept = new Map<string, number>();
  return {
    used: (nonce) => Promise.resolve(kept.has(nonce)),
    mark: (nonce, exp) => {
      const at = now();
      for (const [old, end] of kept) if (end < at) kept.delete(old);
      kept.set(nonce, exp);
      return Promise.resolve();
    },
  };
}

const processNonces = memoryNonces();

export interface AgentGrantsInput extends GrantsInput {
  /** This Passport app's origin. The request must name it as `aud`. */
  readonly authorizer: string;
  /** CAIP-2 of the account's network, such as `midnight:undeployed`. */
  readonly chain: string;
  /** Defaults to one store in memory for the process, which a restart forgets. */
  readonly nonces?: UsedNonces;
}

export type AgentRequestRefusal = 'audience' | 'chain' | 'used';

/** The request is for another app or network, or it got an answer before. */
export class AgentRequestRefusedError extends PassportError {
  readonly _tag = 'AgentRequestRefusedError';
  readonly code = 'AGENT_REQUEST_REFUSED';
  readonly reason: AgentRequestRefusal;

  constructor(reason: AgentRequestRefusal) {
    super(`The agent request was refused (${reason}).`);
    this.name = 'AgentRequestRefusedError';
    this.reason = reason;
  }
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
 * the final label. Throws `RangeError` before any prompt when the request names another account,
 * and `AgentRequestRefusedError` for another `aud` or `chain`, or a `nonce` already answered.
 */
export async function issueAgentGrant(
  input: AgentGrantsInput,
  approval: AgentGrantApproval,
  options: CallOptions = {},
): Promise<IssuedAgentGrant> {
  const { request } = approval;
  const { nonces = processNonces } = input;
  const issue = agentGrantIssue(approval);
  if (request.account !== undefined && request.account !== input.address) {
    throw new RangeError('The request names another account.');
  }
  if (request.aud !== input.authorizer) throw new AgentRequestRefusedError('audience');
  if (request.chain !== input.chain) throw new AgentRequestRefusedError('chain');
  const once = async (): Promise<IssuedGrant> => {
    if (await nonces.used(request.nonce)) throw new AgentRequestRefusedError('used');
    const done = await issueGrant(input, issue, options);
    // Marked once the grant is issued, so a cancelled prompt can be tried again.
    await nonces.mark(request.nonce, request.exp);
    return done;
  };
  // A link opened twice at once would issue twice, and the first answer would open nothing.
  const name = `mn-passport:agent-request:${request.nonce}`;
  const issued = await (input.lock === undefined ? once() : input.lock(name, once));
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
