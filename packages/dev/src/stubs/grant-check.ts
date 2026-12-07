import { ascii, concat } from '@midnight-ntwrk/mn-passport-core';
import type { GrantCheckModule, GrantRecord } from '@midnight-ntwrk/mn-passport-core/chain';
import { sha256 } from '@noble/hashes/sha2.js';

/**
 * A stand-in for the compiled account whose one grant record is `stored()`. Its grant id is a
 * hash of every input, not the circuit's.
 */
export function createStubGrantModule(
  stored: () => GrantRecord | undefined = () => undefined,
): GrantCheckModule {
  return {
    ledger: () => ({
      enc_key: new Uint8Array(32),
      auth_nonce: 0n,
      inbox_count: 0n,
      inbox: {
        member: () => false,
        lookup: () => {
          throw new RangeError('The stub inbox is empty.');
        },
      },
      device_epoch: 0n,
      grant_generation: 0n,
      grants: {
        member: () => stored() !== undefined,
        lookup: () => {
          const record = stored();
          if (record === undefined) throw new RangeError('The stub account holds no grant.');
          return record;
        },
      },
    }),
    pureCircuits: {
      derive_grant_id_with_jubjub: (self, pk, originHash, slot) =>
        sha256(concat(self.bytes, ascii(`${pk.x}:${pk.y}:${slot}`), originHash)),
    },
  };
}
