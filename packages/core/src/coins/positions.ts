import type { EventDetails } from '@midnightntwrk/ledger-v9';
import { toHex } from '../hex.js';
import type { CoinDescription } from '../inbox/entry.js';
import type { BlockRef, CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';

type OutputEvent = Extract<EventDetails, { tag: 'zswapOutput' }>;
type InputEvent = Extract<EventDetails, { tag: 'zswapInput' }>;
// The catch-all `{ tag: string }` arm of the union stops plain narrowing.
const isOutput = (content: EventDetails): content is OutputEvent => content.tag === 'zswapOutput';
const isInput = (content: EventDetails): content is InputEvent => content.tag === 'zswapInput';

export interface BlockEffects {
  /** The tree position of each output, by commitment. */
  readonly outputs: Map<string, bigint>;
  /** The nullifier of each input: the coins that the block spent. */
  readonly nullifiers: Set<string>;
}

/** `undefined` while the indexer has no such block. */
export async function blockEffects(
  indexer: Pick<Indexer, 'zswapEvents'>,
  block: BlockRef,
  options?: CallOptions,
): Promise<BlockEffects | undefined> {
  const events = await indexer.zswapEvents(block, options);
  if (events === undefined) return undefined;
  const { Event } = await import('@midnightntwrk/ledger-v9');
  const effects: BlockEffects = { outputs: new Map(), nullifiers: new Set() };
  for (const raw of events) {
    let content: EventDetails;
    try {
      content = Event.deserialize(raw).content;
    } catch {
      // An event that does not decode cannot hold a coin, so skip it.
      continue;
    }
    if (isOutput(content)) effects.outputs.set(content.commitment, content.mtIndex);
    if (isInput(content)) effects.nullifiers.add(content.nullifier);
  }
  return effects;
}

/**
 * The tree position of each output that `block` made, by commitment. `undefined` while the
 * indexer has no such block.
 */
export async function outputPositions(
  indexer: Pick<Indexer, 'zswapEvents'>,
  block: BlockRef,
  options?: CallOptions,
): Promise<Map<string, bigint> | undefined> {
  return (await blockEffects(indexer, block, options))?.outputs;
}

const coinInfo = (coin: CoinDescription) => ({
  type: toHex(coin.color),
  nonce: toHex(coin.nonce),
  value: coin.value,
});

/** The commitment binds the owner, so no output to another owner can match. */
export async function contractCommitment(
  coin: CoinDescription,
  address: ContractAddress,
): Promise<string> {
  const { ZswapOutput } = await import('@midnightntwrk/ledger-v9');
  return ZswapOutput.newContractOwned(coinInfo(coin), undefined, address).commitment;
}

/** The nullifier that a spend of the contract's coin publishes. */
export async function contractNullifier(
  coin: CoinDescription,
  address: ContractAddress,
): Promise<string> {
  const { ZswapChainState, ZswapInput, ZswapOffer, ZswapOutput } =
    await import('@midnightntwrk/ledger-v9');
  const info = coinInfo(coin);
  // The ledger has no public call for it. An input needs a tree with a leaf at its index,
  // and the nullifier does not depend on that index, so a tree of this one coin is enough.
  const output = ZswapOutput.newContractOwned(info, undefined, address);
  const [tree] = new ZswapChainState().tryApply(
    ZswapOffer.fromOutput(output, info.type, info.value),
  );
  const hashed = tree.postBlockUpdate(new Date(0), 0n);
  return ZswapInput.newContractOwned({ ...info, mt_index: 0n }, undefined, address, hashed)
    .nullifier;
}
