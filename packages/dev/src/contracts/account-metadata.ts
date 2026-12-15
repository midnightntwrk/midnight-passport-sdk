import type { AccountMetadata } from '@midnight-ntwrk/mn-passport-core';
import { check, expectCancel, expectRejection, guarded, type ContractCase } from '../contract.js';

export interface AccountMetadataHarness {
  readonly metadata: AccountMetadata;
  /** The number of provider calls so far. */
  readonly calls: () => number;
  /** Makes the next provider call stay in flight until its signal aborts. */
  readonly hold: () => void;
}

const bytes = (...values: number[]) => Uint8Array.from(values);

export function accountMetadataContract(
  make: () => Promise<AccountMetadataHarness>,
  guardMs = 10_000,
): ContractCase[] {
  return guarded(
    [
      {
        name: 'a write gives revision 1, then one more per write, and a read gives it back',
        async run() {
          const { metadata } = await make();
          check((await metadata.read('a')) === undefined, 'a new namespace is not empty');
          const first = await metadata.write('a', bytes(1, 2), undefined);
          const second = await metadata.write('a', bytes(3), first.revision);
          check(first.revision === 1 && second.revision === 2, 'the revisions are not 1 and 2');
          const read = await metadata.read('a');
          check(read?.revision === 2 && read.data.join() === '3', 'the read is not the last write');
          check((await metadata.read('b')) === undefined, 'a write reached another namespace');
        },
      },
      {
        name: 'a write or delete with a stale revision rejects with MetadataConflictError',
        async run() {
          const { metadata } = await make();
          const first = await metadata.write('a', bytes(1), undefined);
          await expectRejection(
            () => metadata.write('a', bytes(2), undefined),
            'MetadataConflictError',
          );
          await metadata.write('a', bytes(2), first.revision);
          await expectRejection(
            () => metadata.write('a', bytes(3), first.revision),
            'MetadataConflictError',
          );
          await expectRejection(
            () => metadata.delete('a', first.revision),
            'MetadataConflictError',
          );
          check(
            (await metadata.read('a'))?.data.join() === '2',
            'a refused write changed the entry',
          );
        },
      },
      {
        name: 'a revision does not repeat after a delete',
        async run() {
          const { metadata } = await make();
          const first = await metadata.write('a', bytes(1), undefined);
          await metadata.delete('a', first.revision);
          check((await metadata.read('a')) === undefined, 'a deleted entry is still read');
          const again = await metadata.write('a', bytes(2), undefined);
          check(again.revision > first.revision, `revision ${again.revision} repeats`);
        },
      },
      {
        name: 'data above maxEntryBytes rejects before any provider call, and the limit fits',
        async run() {
          const { metadata, calls } = await make();
          const before = calls();
          const error = await expectRejection(
            () => metadata.write('a', new Uint8Array(metadata.maxEntryBytes + 1), undefined),
            'MetadataTooLargeError',
          );
          check(calls() === before, 'a provider call ran before the size check');
          check('maxBytes' in error && error.maxBytes === metadata.maxEntryBytes, 'wrong limit');
          await metadata.write('a', new Uint8Array(metadata.maxEntryBytes).fill(255), undefined);
        },
      },
      {
        name: 'an abort before or during read or write rejects with CancelledError',
        async run() {
          const { metadata, hold } = await make();
          await expectCancel((signal) => metadata.read('a', { signal }), hold);
          await expectCancel(
            (signal) => metadata.write('a', bytes(1), undefined, { signal }),
            hold,
          );
        },
      },
    ],
    guardMs,
  );
}
