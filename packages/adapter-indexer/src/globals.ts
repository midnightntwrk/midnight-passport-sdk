import type { WebSocketConstructorLike } from './subscription.js';

// The package compiles with no platform types. Every supported runtime has these globals.
interface Globals {
  WebSocket?: WebSocketConstructorLike;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const platform = globalThis as typeof globalThis & Globals;

// The handle is a number in browsers and an object in Node.js. Only `clearTimer` reads it.
export const setTimer = (callback: () => void, ms: number): unknown =>
  platform.setTimeout(callback, ms);
export const clearTimer = (handle: unknown): void => platform.clearTimeout(handle);

export const globalWebSocket = (): WebSocketConstructorLike | undefined => platform.WebSocket;
