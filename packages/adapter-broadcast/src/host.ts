import type { NodeSocketConstructor } from './node.js';

// The package compiles with no platform types. Every supported runtime has these globals.
interface Host {
  WebSocket?: NodeSocketConstructor;
  URL: { parse(url: string): { readonly protocol: string } | null };
}

const host = globalThis as typeof globalThis & Host;

export const hostWebSocket = (): NodeSocketConstructor | undefined => host.WebSocket;

export const isSocketUrl = (url: string): boolean => {
  const protocol = host.URL.parse(url)?.protocol;
  return protocol === 'wss:' || protocol === 'ws:';
};
