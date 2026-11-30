// The block 0 hash of each registered network. Change them only in a release.
const GENESIS: ReadonlyMap<string, string> = new Map([
  ['mainnet', '1941ca8e2bb88146c14dea084d3be7eb6e96ca7135429c543848b628124f2854'],
  ['preprod', 'df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b'],
  ['preview', '3c096de209e06a1a8c52be7bda109ee8c891a42288c0a9db5495f9616dd13796'],
]);

export interface MidnightChainId {
  /** `midnight:` and the network ID. */
  readonly caip2Id: string;
  readonly networkId: string;
  /** Lowercase hex with no `0x`. `undefined` for a name that the registry does not hold. */
  readonly genesisHash: string | undefined;
}

/**
 * Throws `RangeError` unless `caip2Id` is a canonical Midnight CAIP-2 ID. A name outside the
 * MIP-0008 registry, such as `undeployed`, also throws unless `allowUnregistered` is set.
 */
export function midnightChainId(
  caip2Id: string,
  options: { readonly allowUnregistered?: boolean } = {},
): MidnightChainId {
  const colon = caip2Id.indexOf(':');
  const networkId = caip2Id.slice(colon + 1);
  // CAIP-2 allows uppercase, but the registry spelling is lowercase: one ID for each network.
  if (caip2Id.slice(0, colon) !== 'midnight' || !/^[-_a-z0-9]{1,32}$/.test(networkId)) {
    throw new RangeError(`${caip2Id} is not a canonical Midnight CAIP-2 ID.`);
  }
  const genesisHash = GENESIS.get(networkId);
  if (genesisHash === undefined && options.allowUnregistered !== true) {
    throw new RangeError(`${caip2Id} is not in the MIP-0008 registry. Only a local mode takes it.`);
  }
  return { caip2Id, networkId, genesisHash };
}
