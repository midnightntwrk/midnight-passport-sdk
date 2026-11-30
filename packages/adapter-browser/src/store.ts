import { TimeoutError, type DeviceKeys, type LocalStore } from '@midnight-ntwrk/mn-passport-core';

const ENTRIES = 'entries';
const MAX_KEY_BYTES = 120;
const BLOCKED_MS = 5_000;

function checked(key: string): string {
  // The Node.js store cannot keep a lone surrogate apart, so both stores refuse it.
  if (/\p{Cs}/u.test(key)) throw new TypeError('A store key must be well-formed UTF-16.');
  if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) {
    throw new TypeError(`A store key has at most ${MAX_KEY_BYTES} UTF-8 bytes.`);
  }
  return key;
}

function settled<A>(request: IDBRequest<A>): Promise<A> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- `onerror` runs only when `error` holds a DOMException.
    request.onerror = () => reject(request.error);
  });
}

// A connection that this adapter did not open can block the delete with no end.
function deleted(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    request.onsuccess = () => {
      clearTimeout(timer);
      resolve();
    };
    request.onerror = () => {
      clearTimeout(timer);
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- `onerror` runs only when `error` holds a DOMException.
      reject(request.error);
    };
    request.onblocked = () => {
      timer = setTimeout(() => reject(new TimeoutError(BLOCKED_MS)), BLOCKED_MS);
    };
  });
}

const KEYS = 'device-keys';

interface Database {
  transact<A>(
    name: typeof ENTRIES | typeof KEYS,
    mode: IDBTransactionMode,
    work: (objects: IDBObjectStore) => IDBRequest<A>,
  ): Promise<A>;
  wipe(): Promise<void>;
}

/** One connection to the IndexedDB database named `namespace`, shared by the store and the keys. */
export function indexedDatabase(namespace: string): Database {
  let opened: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    if (opened) return opened;
    // Version 1 has the entries only, so an upgrade adds what is missing.
    const request = indexedDB.open(namespace, 2);
    request.onupgradeneeded = () => {
      const names = request.result.objectStoreNames;
      for (const name of [ENTRIES, KEYS]) {
        if (!names.contains(name)) request.result.createObjectStore(name);
      }
    };
    const next = settled(request).then((db) => {
      // A wipe in another tab must not wait for this connection.
      db.onversionchange = () => {
        db.close();
        opened = undefined;
      };
      db.onclose = () => (opened = undefined);
      return db;
    });
    next.catch(() => (opened = undefined));
    return (opened = next);
  };
  return {
    async transact(name, mode, work) {
      const transaction = (await open()).transaction(name, mode);
      const request = work(transaction.objectStore(name));
      return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve(request.result);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- The adapter never calls `abort()`, so `error` holds a DOMException here.
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
      });
    },
    async wipe() {
      const db = await opened?.catch(() => undefined);
      db?.close();
      opened = undefined;
      await deleted(namespace);
    },
  };
}

/** `wipe()` deletes the whole database, the device keys too. */
export function indexedDbStore(db: Database): LocalStore {
  const transact = <A>(
    mode: IDBTransactionMode,
    work: (entries: IDBObjectStore) => IDBRequest<A>,
  ): Promise<A> => db.transact(ENTRIES, mode, work);

  return {
    async get(key) {
      const id = checked(key);
      const value = await transact<unknown>('readonly', (entries) => entries.get(id));
      return value instanceof Uint8Array ? value : undefined;
    },
    async set(key, value) {
      const id = checked(key);
      // A view stores its whole buffer, so store a copy of the view only.
      await transact('readwrite', (entries) => entries.put(value.slice(), id));
    },
    async delete(key) {
      const id = checked(key);
      await transact('readwrite', (entries) => entries.delete(id));
    },
    async keys() {
      const keys = await transact('readonly', (entries) => entries.getAllKeys());
      return keys.filter((key): key is string => typeof key === 'string');
    },
    wipe: () => db.wipe(),
  };
}

/** Non-extractable AES-256-GCM keys. IndexedDB keeps the key object, never its bytes. */
export function indexedDbDeviceKeys(db: Database): DeviceKeys {
  return {
    async create(name) {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
      await db.transact(KEYS, 'readwrite', (keys) => keys.put(key, checked(name)));
      return key;
    },
    async get(name) {
      const key = await db.transact<unknown>(KEYS, 'readonly', (keys) => keys.get(checked(name)));
      return key instanceof CryptoKey ? key : undefined;
    },
    async delete(name) {
      await db.transact(KEYS, 'readwrite', (keys) => keys.delete(checked(name)));
    },
  };
}
