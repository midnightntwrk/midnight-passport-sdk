/** The base of every SDK error. Match on `_tag` or `code`, not on `instanceof`. */
export abstract class PassportError extends Error {
  abstract readonly _tag: string;
  abstract readonly code: string;
}

export const tagOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && '_tag' in error ? error._tag : undefined;
