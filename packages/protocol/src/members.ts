import { asciiText, fromBase64url } from './base64url.js';

export type Members = Readonly<Record<string, unknown>>;

const HEX32 = /^[0-9a-f]{64}$/;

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
