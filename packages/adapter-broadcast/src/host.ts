import type { AbortSignalLike } from '@midnight-ntwrk/mn-passport-core';
import type { NodeSocketConstructor } from './node.js';

interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(): void;
}

// The package compiles with no platform types. Every supported runtime has these globals.
interface Host {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  AbortController: new () => AbortControllerLike;
  WebSocket?: NodeSocketConstructor;
  URL: { parse(url: string): { readonly protocol: string } | null };
}

const host = globalThis as typeof globalThis & Host;

// The handle is a number in browsers and an object in Node.js. Only `clearTimer` reads it.
export const setTimer = (callback: () => void, ms: number): unknown =>
  host.setTimeout(callback, ms);
export const clearTimer = (handle: unknown): void => host.clearTimeout(handle);
export const newAbortController = (): AbortControllerLike => new host.AbortController();

// A host timer fires a longer delay at once.
const MAX_TIMER_MS = 2_147_483_647;

/** Throws `RangeError` unless `ms` is an integer from 0 to 2,147,483,647. */
export function checkMs(name: string, ms: number): number {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be an integer from 0 to ${MAX_TIMER_MS}.`);
  }
  return ms;
}

export const hostWebSocket = (): NodeSocketConstructor | undefined => host.WebSocket;

export const isSocketUrl = (url: string): boolean => {
  const protocol = host.URL.parse(url)?.protocol;
  return protocol === 'wss:' || protocol === 'ws:';
};
