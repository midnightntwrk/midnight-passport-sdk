import {
  InvalidNameError,
  NameClosedError,
  NameNotRegisteredError,
  NameRefusedError,
  NameWriteFailedError,
  NamesUnreachableError,
  UpstreamError,
  type PassportError,
} from '@midnight-ntwrk/mn-passport-core';

// The name SDK's message can hold the indexer URL, so only its code passes.
export const codeOf = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
};

const transactionIdOf = (error: unknown): string | undefined =>
  typeof error === 'object' &&
  error !== null &&
  'transactionId' in error &&
  typeof error.transactionId === 'string'
    ? error.transactionId
    : undefined;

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

/**
 * For a failed registration with no seam error. The node can report a contract refusal as
 * `NETWORK_ERROR`, so on this side it is never "unreachable".
 */
export function writeError(error: unknown, fullName: string, parent: string): PassportError {
  switch (codeOf(error)) {
    case 'REGISTRATION_CLOSED':
      return new NameClosedError('closed');
    case 'TX_FAILED':
      return new NameWriteFailedError(transactionIdOf(error));
    case 'NETWORK_ERROR':
      return new NameWriteFailedError(undefined);
    case 'DOMAIN_NOT_FOUND':
      return readError(error, parent);
    default:
      return readError(error, fullName);
  }
}
