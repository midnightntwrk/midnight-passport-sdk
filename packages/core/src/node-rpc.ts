/** `0x` and 64 hex digits, as a node writes a block hash. */
export const isNodeHash = (value: unknown): value is string =>
  typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);

/** The height in a node block header, or `undefined` when it has none. */
export function headerHeight(header: unknown): number | undefined {
  const number =
    typeof header === 'object' && header !== null && 'number' in header ? header.number : undefined;
  return typeof number === 'string' && /^0x[0-9a-fA-F]{1,13}$/.test(number)
    ? Number.parseInt(number, 16)
    : undefined;
}
