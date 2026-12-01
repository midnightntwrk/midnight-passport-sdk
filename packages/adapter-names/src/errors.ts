import {
  InvalidNameError,
  NameNotRegisteredError,
  NameRefusedError,
  NamesUnreachableError,
  UpstreamError,
  type PassportError,
} from '@midnight-ntwrk/mn-passport-core';

// The name SDK's message can hold the indexer URL, so only its code passes.
const codeOf = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
};

/** For a failed read. Anything the map does not know is neither "not registered" nor "unreachable". */
export function readError(error: unknown, fullName: string): PassportError {
  const code = codeOf(error);
  switch (code) {
    case 'DOMAIN_NOT_FOUND':
      return new NameNotRegisteredError(fullName);
    case 'INVALID_DOMAIN':
      return new InvalidNameError();
    case 'NETWORK_ERROR':
      return new NamesUnreachableError();
    case 'RESOLVER_MISMATCH':
    case 'RESOLVER_CODE_MISMATCH':
    case 'OWNER_MISMATCH':
    case 'CONTRACT_NOT_FOUND':
      return new NameRefusedError('resolver');
    default:
      return new UpstreamError({ sourceTag: 'midnames', sourceCode: code });
  }
}
