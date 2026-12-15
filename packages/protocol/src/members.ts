import { asciiText, fromBase64url } from './base64url.js';

export type Members = Readonly<Record<string, unknown>>;

const HEX32 = /^[0-9a-f]{64}$/;

const AGENT_CLIENT_ID = [
  /^rdns:(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*$/,
  /^mais:[a-z0-9._~-]{1,128}$/,
  /^self:[a-z0-9_-]{1,64}$/,
];

/** True for a `client_id` in a non-browser form. A web origin is false. */
export function isAgentClientId(clientId: string): boolean {
  return AGENT_CLIENT_ID.some((form) => form.test(clientId));
}

export const isMembers = (value: unknown): value is Members =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isHex32 = (value: unknown): value is string =>
  typeof value === 'string' && HEX32.test(value);

export const isUint = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Every member of `object` is in `allowed`, and every one of `required` is present. */
export function hasMembers(
  object: Members,
  allowed: readonly string[],
  required: readonly string[] = allowed,
): boolean {
  const keys = Object.keys(object);
  return keys.every((key) => allowed.includes(key)) && required.every((key) => keys.includes(key));
}

/** The JSON object in a `base64url(ASCII JSON)` parameter. Every member is ASCII by rule. */
export function readJsonParam(param: string): Members | undefined {
  const bytes = fromBase64url(param);
  const text = bytes === undefined ? undefined : asciiText(bytes);
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isMembers(value) ? value : undefined;
}

// The RFC 6454 serialization: lowercase ASCII host, no path, and no default port.
const ORIGIN =
  /^(?:https:\/\/((?:[a-z0-9-]+\.)*[a-z0-9-]+)|http:\/\/(localhost))(?::([1-9]\d{0,4}))?$/;

/** The host of a normalized web origin, else `undefined`. */
export function originHost(origin: string): string | undefined {
  const match = ORIGIN.exec(origin);
  const port = match?.[3];
  const defaultPort = origin.startsWith('https:') ? '443' : '80';
  if (port !== undefined && (Number(port) > 65535 || port === defaultPort)) return undefined;
  return match?.[1] ?? match?.[2];
}
