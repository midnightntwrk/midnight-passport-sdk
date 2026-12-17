import type { WebSocketConstructorLike } from './subscription.js';

// The package compiles with no platform types. Every supported runtime has these globals.
interface Globals {
  WebSocket?: WebSocketConstructorLike;
}

const platform = globalThis as typeof globalThis & Globals;

export const globalWebSocket = (): WebSocketConstructorLike | undefined => platform.WebSocket;
