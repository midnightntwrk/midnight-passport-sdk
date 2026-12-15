import {
  fromHex,
  signGrantDigest,
  swapPointEndian,
  toHex,
  type CallOptions,
  type ContractAddress,
  type Indexer,
  type KeyProvider,
} from '@midnight-ntwrk/mn-passport-core';
import {
  GrantAnswerError,
  checkGrantAnswer,
  type CheckedGrant,
  type GrantCheckModule,
} from '@midnight-ntwrk/mn-passport-core/chain';
import {
  GRANT_REQUEST_MAX_LIFETIME_SECONDS,
  PROTOCOL_VERSION,
  agentBinding,
  agentGrantLink,
  decodeGrantRequest,
  encodeGrantProof,
  encodeGrantRequest,
  grantRequestDigest,
  isAgentClientId,
  readAgentGrantResponse,
  type AgentGrantRequest,
  type GrantScope,
} from '@midnight-ntwrk/mn-passport-protocol';

export interface AgentGrantRequestInput {
  /** The grant key. It signs the request and, once granted, each spend. */
  readonly key: KeyProvider & { readonly scheme: 'jubjub' };
  /** `rdns:`, `mais:`, or `self:`. The owner may rename a `self:` label only. */
  readonly label: string;
  /** The Passport app origin. */
  readonly authorizer: string;
  /** CAIP-2, such as `midnight:undeployed`. */
  readonly chain: string;
  /** Leave it out to let the owner choose the account. */
  readonly account?: ContractAddress;
  readonly scope: GrantScope;
  /** UNIX seconds. The owner must answer within 10 minutes. */
  readonly now: number;
  readonly randomBytes: (length: number) => Uint8Array;
  readonly options?: CallOptions;
}

export interface AgentGrantAsk {
  /** The text that a QR code or a link carries to the owner. */
  readonly link: string;
  /** Keep it until the answer comes. The answer is checked against it. */
  readonly request: string;
}

export interface AgentGrantReceiveInput {
  readonly module: GrantCheckModule;
  readonly indexer: Pick<Indexer, 'callInputs'>;
  readonly options?: CallOptions;
}

export type AgentGrantAnswer =
  | {
      readonly result: 'granted';
      /** Stable across key replacement. A lookup key, never proof of current authority.
       * Replace the stored grant atomically and checkHeldGrant before acting. */
      readonly identity: {
        readonly chain: string;
        readonly account: ContractAddress;
        readonly service: string;
      };
      readonly grant: CheckedGrant;
    }
  /** `error` is a MIP code, such as `access_denied`. */
  | { readonly result: 'denied' | 'error'; readonly error: string };

/** Signs a request for one grant with the grant key, with one prompt at most. */
export async function requestAgentGrant(input: AgentGrantRequestInput): Promise<AgentGrantAsk> {
  const { key, label, now, options } = input;
  if (!isAgentClientId(label)) throw new RangeError('label must be an rdns:, mais:, or self: id.');
  const pk = toHex(swapPointEndian(await key.publicKey(options)));
  const fields: AgentGrantRequest = {
    v: PROTOCOL_VERSION,
    chain: input.chain,
    aud: input.authorizer,
    iat: now,
    exp: now + GRANT_REQUEST_MAX_LIFETIME_SECONDS,
    client_id: label,
    ...(input.account === undefined ? {} : { account: input.account }),
    grantee: { scheme: 'schnorr_jubjub', pk },
    grants: [{ slot: 0, scope: input.scope }],
    nonce: toHex(input.randomBytes(32)),
  };
  const request = encodeGrantRequest(fields);
  const signature = await signGrantDigest(key, grantRequestDigest(request), options);
  const proof = encodeGrantProof({ type: 'signature', key_signature: toHex(signature) });
  return { link: agentGrantLink(request, proof), request };
}

/**
 * Checks the owner's answer against `request` and against the chain. A refused answer throws
 * `GrantAnswerError`; on `not-indexed`, try the same answer again later. A failed chain read
 * throws.
 */
export async function receiveAgentGrant(
  input: AgentGrantReceiveInput,
  request: string,
  answer: string,
): Promise<AgentGrantAnswer> {
  const asked = decodeGrantRequest(request, agentBinding);
  const [grant] = asked.ok ? asked.request.grants : [];
  if (!asked.ok || grant === undefined) throw new RangeError('request is not an agent request.');
  const read = readAgentGrantResponse(answer);
  if (read === undefined) throw new GrantAnswerError('malformed');
  if (read.result !== 'granted') return read;
  const { chain, account, client_id, grantee } = asked.request;
  const service = read.client_id ?? client_id;
  // Only a self-assigned label can be changed during approval.
  if (service !== client_id && !(client_id.startsWith('self:') && service.startsWith('self:'))) {
    throw new GrantAnswerError('answer');
  }
  const check = await checkGrantAnswer(
    input,
    {
      chain,
      ...(account === undefined ? {} : { account }),
      clientId: service,
      publicKey: fromHex(grantee.pk) ?? new Uint8Array(64),
      scope: grant.scope,
    },
    read,
  );
  if (!check.ok) throw new GrantAnswerError(check.reason);
  return {
    result: 'granted',
    identity: { chain, account: check.grant.address, service },
    grant: check.grant,
  };
}
