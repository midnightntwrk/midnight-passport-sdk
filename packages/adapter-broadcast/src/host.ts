import type { NodeSocketConstructor } from './node.js';

// The package compiles with no platform types. Every supported runtime has these globals.
interface Host {
  WebSocket?: NodeSocketConstructor;
  URL: { parse(url: string): { readonly protocol: string } | null };
  TextDecoder: new (
    label: 'utf-8',
    options: { readonly fatal: true },
  ) => { decode(bytes: Uint8Array): string };
}

const host = globalThis as typeof globalThis & Host;

/** Throws on bytes that are not UTF-8. */
export const decodeUtf8 = (bytes: Uint8Array): string =>
  new host.TextDecoder('utf-8', { fatal: true }).decode(bytes);

export const hostWebSocket = (): NodeSocketConstructor | undefined => host.WebSocket;

export const isSocketUrl = (url: string): boolean => {
  const protocol = host.URL.parse(url)?.protocol;
  return protocol === 'wss:' || protocol === 'ws:';
};
