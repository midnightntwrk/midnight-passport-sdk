import {
  fromHex,
  grantScopeArguments,
  toHex,
  type PaymentAttempt,
} from '@midnight-ntwrk/mn-passport-core';
import type { HeldGrant } from '@midnight-ntwrk/mn-passport-core/chain';
import {
  readRequestedGrants,
  requestedGrantsJson,
  type GrantScope,
} from '@midnight-ntwrk/mn-passport-protocol';

/** What the agent keeps between processes. Plain text, so any store holds it. */
export interface AgentState {
  /** A software key, 32 bytes big-endian. A key held in a key store leaves it out. */
  readonly secretKey?: Uint8Array;
  /** The request text, until its answer comes. */
  readonly request?: string;
  /** Store it again after each spend: the next spend needs the new spent total. */
  readonly grant?: HeldGrant & { readonly scope: GrantScope };
}

const VERSION = 1;
const HEX = /^(?:[0-9a-f]{2})+$/;
const DECIMAL = /^(0|[1-9]\d{0,38})$/;
const decimal = (value: unknown): value is string =>
  typeof value === 'string' && DECIMAL.test(value);

/** Holds the secret key when the state has one: store the text as a secret. */
export function encodeAgentState(state: AgentState): string {
  const { secretKey, request, grant } = state;
  return JSON.stringify({
    v: VERSION,
    ...(secretKey === undefined ? {} : { secretKey: toHex(secretKey) }),
    ...(request === undefined ? {} : { request }),
    ...(grant === undefined
      ? {}
      : {
          grant: {
            address: grant.address,
            grantId: toHex(grant.grantId),
            originHash: toHex(grant.originHash),
            slot: grant.slot,
            salt: toHex(grant.opening.salt),
            spent: grant.opening.spent.toString(),
            withdrawal: grant.withdrawal,
            ...(grant.pending === undefined
              ? {}
              : { pending: grant.pending.map((total) => total.toString()) }),
            scope: requestedGrantsJson([{ slot: grant.slot, scope: grant.scope }])[0],
          },
        }),
  });
}

const hexOf = (value: unknown, length: number): Uint8Array | undefined =>
  typeof value === 'string' && HEX.test(value) && value.length === 2 * length
    ? fromHex(value)
    : undefined;

function readWithdrawal(value: unknown): HeldGrant['withdrawal'] {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('attempts' in value)) {
    return undefined;
  }
  const { id, attempts } = value;
  if (
    typeof id !== 'string' ||
    !hexOf(id, 16) ||
    !Array.isArray(attempts) ||
    attempts.length === 0
  ) {
    return undefined;
  }
  const checked: PaymentAttempt[] = [];
  const values: readonly unknown[] = attempts;
  for (const attempt of values) {
    if (
      typeof attempt !== 'object' ||
      attempt === null ||
      !('id' in attempt) ||
      !('deadline' in attempt)
    ) {
      return undefined;
    }
    const { id, deadline } = attempt;
    if (
      typeof id !== 'string' ||
      !HEX.test(id) ||
      typeof deadline !== 'number' ||
      !Number.isSafeInteger(deadline) ||
      deadline <= 0
    ) {
      return undefined;
    }
    checked.push({ id, deadline });
  }
  return { id, attempts: checked };
}

/** `undefined` for any text that `encodeAgentState` did not give. */
export function decodeAgentState(text: string): AgentState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { v, secretKey, request, grant } = value as Record<string, unknown>;
  if (v !== VERSION || (request !== undefined && typeof request !== 'string')) return undefined;
  const key = secretKey === undefined ? undefined : hexOf(secretKey, 32);
  if (secretKey !== undefined && key === undefined) return undefined;
  const state = {
    ...(key === undefined ? {} : { secretKey: key }),
    ...(request === undefined ? {} : { request }),
  };
  if (grant === undefined) return state;
  if (typeof grant !== 'object' || grant === null) return undefined;
  const g = grant as Record<string, unknown>;
  const grantId = hexOf(g.grantId, 32);
  const originHash = hexOf(g.originHash, 32);
  const salt = hexOf(g.salt, 32);
  const pending: readonly unknown[] | undefined =
    g.pending === undefined ? [] : Array.isArray(g.pending) ? g.pending : undefined;
  const withdrawal = readWithdrawal(g.withdrawal);
  const read = readRequestedGrants([g.scope]);
  const scope = typeof read === 'string' ? undefined : read[0]?.scope;
  if (
    typeof g.address !== 'string' ||
    hexOf(g.address, 32) === undefined ||
    g.slot !== 0 ||
    !decimal(g.spent) ||
    pending === undefined ||
    !pending.every(decimal) ||
    (g.withdrawal !== undefined &&
      (!withdrawal ||
        pending.length !== 1 ||
        pending[0] === undefined ||
        BigInt(pending[0]) <= BigInt(g.spent))) ||
    grantId === undefined ||
    originHash === undefined ||
    salt === undefined ||
    scope === undefined ||
    // An agent grant never reads, and the opening of one that reads needs its key.
    scope.read
  ) {
    return undefined;
  }
  const zero = new Uint8Array(32);
  const opening = {
    salt,
    scope: grantScopeArguments(scope, { rpIdHash: zero, readPkHash: zero }),
    spent: BigInt(g.spent),
  };
  return {
    ...state,
    grant: {
      address: g.address,
      grantId,
      originHash,
      slot: 0,
      opening,
      ...(withdrawal && { withdrawal }),
      ...(g.pending === undefined ? {} : { pending: pending.map((total) => BigInt(total)) }),
      scope,
    },
  };
}
