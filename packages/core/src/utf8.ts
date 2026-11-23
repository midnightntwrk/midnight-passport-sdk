// `core` has no platform types. Every supported runtime has `TextDecoder`.
const host = globalThis as typeof globalThis & {
  TextDecoder: new (
    label: 'utf-8',
    options: { readonly fatal: true },
  ) => { decode(bytes: Uint8Array): string };
};

/** Throws on bytes that are not UTF-8. */
export const decodeUtf8 = (bytes: Uint8Array): string =>
  new host.TextDecoder('utf-8', { fatal: true }).decode(bytes);
