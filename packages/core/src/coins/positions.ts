import type { EventDetails } from '@midnightntwrk/ledger-v9';
import { toHex } from '../hex.js';
import type { CoinDescription } from '../inbox/entry.js';
import type { BlockRef, CallOptions, ContractAddress } from '../seams/common.js';
import type { Indexer } from '../seams/indexer.js';

type OutputEvent = Extract<EventDetails, { tag: 'zswapOutput' }>;
// The catch-all `{ tag: string }` arm of the union stops plain narrowing.
const isOutput = (content: EventDetails): content is OutputEvent => content.tag === 'zswapOutput';

/**
 * The tree position of each output that `block` made, by commitment. `undefined` while the
 * indexer has no such block.
 */
export async function outputPositions(
  indexer: Pick<Indexer, 'zswapEvents'>,
  block: BlockRef,
  options?: CallOptions,
): Promise<Map<string, bigint> | undefined> {
  const events = await indexer.zswapEvents(block, options);
  if (events === undefined) return undefined;
  const { Event } = await import('@midnightntwrk/ledger-v9');
  const positions = new Map<string, bigint>();
  for (const raw of events) {
    let content: EventDetails;
    try {
      content = Event.deserialize(raw).content;
    } catch {
      // An event that does not decode cannot hold a coin, so skip it.
      continue;
    }
    if (isOutput(content)) positions.set(content.commitment, content.mtIndex);
  }
  return positions;
}

/** The commitment binds the owner, so no output to another owner can match. */
export async function contractCommitment(
  coin: CoinDescription,
  address: ContractAddress,
): Promise<string> {
  const { ZswapOutput } = await import('@midnightntwrk/ledger-v9');
  const info = { type: toHex(coin.color), nonce: toHex(coin.nonce), value: coin.value };
  return ZswapOutput.newContractOwned(info, undefined, address).commitment;
}
