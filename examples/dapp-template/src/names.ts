import { createNames } from '@midnight-ntwrk/mn-passport-adapter-names';
import type { SignInVerifier } from '@midnight-ntwrk/mn-passport-connect';

/**
 * The name registry that a sign-in is checked against. With no registry, no name resolves, so
 * every sign-in is refused as `name`. Never trust the name that comes with the sign-in.
 */
export function signInNames(at: {
  readonly networkId: string;
  readonly indexerUrl: string;
  readonly namesRoot: string;
}): SignInVerifier['names'] {
  if (at.namesRoot === '') return { resolve: async () => '', namesOf: async () => [] };
  return createNames({
    networkId: at.networkId,
    indexerUrl: at.indexerUrl,
    indexerWsUrl: `${at.indexerUrl.replace(/^http/, 'ws')}/ws`,
    rootResolver: at.namesRoot,
    parent: 'passport.night',
  });
}
