import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  CancelledError,
  MetadataConflictError,
  MetadataTooLargeError,
  type AccountMetadata,
  type CallOptions,
  type MetadataEntry,
} from '@midnight-ntwrk/mn-passport-core';
import { withCall, type WaasClient } from './client.js';

const ROOT = 'passport';
// The provider kept a 1500-byte object live and refused 2100 bytes.
const MAX_OBJECT_BYTES = 1500;
// Hex doubles it. One full entry still fits in one object: the backup-key entry is about 400 bytes.
const MAX_ENTRY_BYTES = 640;

/** `d` is hex. An entry with no `d` is a delete that keeps its revision. */
interface Stored {
  readonly r: number;
  readonly d?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const entriesOf = (metadata: unknown): Record<string, unknown> => {
  const root = isRecord(metadata) && Object.hasOwn(metadata, ROOT) ? metadata[ROOT] : undefined;
  return isRecord(root) ? root : {};
};

// Any session of the user can write the object, so a malformed entry reads as no entry.
const entryOf = (entries: Record<string, unknown>, namespace: string): Stored | undefined => {
  const value = Object.hasOwn(entries, namespace) ? entries[namespace] : undefined;
  if (!isRecord(value)) return undefined;
  const { r, d } = value;
  if (typeof r !== 'number' || !Number.isSafeInteger(r) || r < 1) return undefined;
  if (d === undefined) return { r };
  return typeof d === 'string' && /^(?:[0-9a-f]{2})*$/.test(d) ? { r, d } : undefined;
};

// A provider update replaces all namespaces. Never release a lock while an aborted
// update is still in flight, since the provider itself takes no abort signal.
const writing = new Set<string>();

async function exclusive<A>(wallet: string, namespace: string, run: () => Promise<A>): Promise<A> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request('passport:waas-metadata', { ifAvailable: true }, (lock) => {
      if (!lock) throw new MetadataConflictError(namespace);
      return run();
    });
  }
  if (writing.has(wallet)) throw new MetadataConflictError(namespace);
  writing.add(wallet);
  try {
    return await run();
  } finally {
    writing.delete(wallet);
  }
}

/**
 * Keeps all entries in one provider object under one key. Other keys of that object stay. A
 * write that would make the object larger than the provider keeps rejects with
 * `MetadataTooLargeError` before the write. With compareAndSetMetadata, competing
 * devices get a typed conflict. Otherwise coordination covers same-origin Web Locks
 * or, without Web Locks, writers for the same wallet in this module instance.
 */
export function createWaasMetadata<W extends { readonly address: string }>(
  client: WaasClient<W>,
): AccountMetadata {
  const change = (
    namespace: string,
    data: Uint8Array | undefined,
    revision: number | undefined,
    options: CallOptions | undefined,
  ): Promise<Stored> =>
    withCall(options?.signal, (step) => {
      const update = async (): Promise<Stored> => {
        const { metadata } = await step(() => client.refreshUser());
        const entries = entriesOf(metadata);
        const current = entryOf(entries, namespace);
        if ((current?.d === undefined ? undefined : current.r) !== revision) {
          throw new MetadataConflictError(namespace);
        }
        const r = (current?.r ?? 0) + 1;
        const next: Stored = data === undefined ? { r } : { r, d: bytesToHex(data) };
        const object = {
          ...(isRecord(metadata) ? metadata : {}),
          [ROOT]: { ...entries, [namespace]: next },
        };
        const bytes = utf8ToBytes(JSON.stringify(object)).length;
        if (bytes > MAX_OBJECT_BYTES) throw new MetadataTooLargeError(bytes, MAX_OBJECT_BYTES);
        if (options?.signal?.aborted) throw new CancelledError('caller');
        if (client.compareAndSetMetadata) {
          if (!(await client.compareAndSetMetadata(metadata, object)))
            throw new MetadataConflictError(namespace);
        } else {
          await client.updateUser({ userFields: { metadata: object } });
        }
        const back = entryOf(
          entriesOf((await step(() => client.refreshUser())).metadata),
          namespace,
        );
        if (back?.r !== next.r || back.d !== next.d) throw new MetadataConflictError(namespace);
        return next;
      };
      return step(() =>
        client.compareAndSetMetadata
          ? update()
          : exclusive(client.walletAccount.address.toLowerCase(), namespace, update),
      );
    });

  return {
    maxEntryBytes: MAX_ENTRY_BYTES,
    read: (namespace, options) =>
      withCall(options?.signal, async (step): Promise<MetadataEntry | undefined> => {
        const { metadata } = await step(() => client.refreshUser());
        const entry = entryOf(entriesOf(metadata), namespace);
        if (entry?.d === undefined) return undefined;
        return { namespace, revision: entry.r, data: hexToBytes(entry.d) };
      }),
    async write(namespace, data, revision, options) {
      if (data.length > MAX_ENTRY_BYTES) {
        throw new MetadataTooLargeError(data.length, MAX_ENTRY_BYTES);
      }
      const stored = await change(namespace, data, revision, options);
      return { namespace, revision: stored.r, data: data.slice() };
    },
    async delete(namespace, revision, options) {
      await change(namespace, undefined, revision, options);
    },
  };
}
