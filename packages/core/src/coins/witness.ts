import { toHex } from '../hex.js';
import { PassportError } from '../passport-error.js';
import type { CoinDescription } from '../inbox/entry.js';
import { coinId, type CoinStore, type HeldCoin } from './store.js';

/** A held coin in the contract's field names. */
type QualifiedCoin = CoinDescription & { readonly mt_index: bigint };

// A type alias, not an interface, so that it fits the `witnesses` record of `buildAccCall`.
/** The ACC keeps no private state, so the witness only passes it on. */
export type HeldCoinWitnesses = Record<
  'held_coin',
  (context: { readonly privateState: undefined }, color: Uint8Array) => [undefined, QualifiedCoin]
>;

/** The store no longer holds the coin at the position that the signature covers. */
export class CoinNotHeldError extends PassportError {
  readonly _tag = 'CoinNotHeldError';
  readonly code = 'COIN_NOT_HELD';

  constructor() {
    super('The coin store no longer holds the selected coin at that tree position.');
    this.name = 'CoinNotHeldError';
  }
}

/**
 * The witnesses of a shielded withdraw of `coin`, which the signature covers. The circuit gets this
 * coin only, and only while `store` still holds it at the same position. The witness runs before
 * the signature check, so it does not retire the coin: call `store.markSpent` after the spend
 * lands.
 */
export function heldCoinWitness(store: CoinStore, coin: HeldCoin): HeldCoinWitnesses {
  const pinned: QualifiedCoin = {
    nonce: coin.nonce.slice(),
    color: coin.color.slice(),
    value: coin.value,
    mt_index: coin.mtIndex,
  };
  const id = coinId(coin);
  return {
    held_coin(context, color) {
      if (toHex(color) !== toHex(pinned.color)) {
        throw new RangeError('The circuit asks for another color than the selected coin.');
      }
      // A new position or a spend after the signature would make the proof fail on chain.
      const live = store.coins().find((c) => coinId(c) === id);
      if (live?.state !== 'held' || live.mtIndex !== pinned.mt_index) throw new CoinNotHeldError();
      return [
        context.privateState,
        { ...pinned, nonce: pinned.nonce.slice(), color: pinned.color.slice() },
      ];
    },
  };
}
