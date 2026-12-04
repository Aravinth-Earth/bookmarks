/**
 * The device's copy of the v2 rows, and the queue of rows it still has to push.
 *
 * Rows stay sealed here exactly as they arrived or were made. The plaintext lives in the page's
 * memory while a vault is open; a copy of this browser profile holds ciphertext, like the v1
 * document store does.
 *
 * The adapter is four methods so the logic can run under `node --test` without IndexedDB.
 */

export const ROW_DB = 'bookmarks-rows';
export const ROW_DB_VERSION = 1;
export const ROW_STORE = 'rows';
export const PENDING_STORE = 'pending';
export const META_STORE = 'meta';
export const SEQ_KEY = 'seq';

/** The rows store over any adapter with get/put/delete/entries/clear. */
export function createRowStore(adapter) {
  if (!adapter) throw new Error('bookmarks: a row store needs an adapter');

  async function pending() {
    return adapter.entries(PENDING_STORE);
  }

  return {
    async allRows() {
      return adapter.entries(ROW_STORE);
    },

    async pendingRows() {
      return pending();
    },

    async pendingCount() {
      return (await pending()).length;
    },

    async putRow(row) {
      await adapter.put(ROW_STORE, row);
    },

    async queue(row) {
      await adapter.put(PENDING_STORE, row);
    },

    async ack(keys) {
      for (const key of keys) await adapter.delete(PENDING_STORE, key);
    },

    async seq() {
      const record = await adapter.get(META_STORE, SEQ_KEY);
      return Number.isInteger(record?.value) && record.value >= 0 ? record.value : 0;
    },

    async setSeq(seq) {
      if (!Number.isInteger(seq) || seq < 0) throw new Error('bookmarks: a sequence is zero or more');
      await adapter.put(META_STORE, { key: SEQ_KEY, value: seq });
    },

    async clear() {
      await adapter.clear();
    }
  };
}

/** The in-memory adapter; tests and a page with no IndexedDB use it. */
export function memoryRowAdapter() {
  const stores = new Map();

  function store(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  }

  return {
    async get(name, key) {
      return store(name).get(key) ?? null;
    },
    async put(name, value) {
      store(name).set(value.key, structuredClone(value));
    },
    async delete(name, key) {
      return store(name).delete(key);
    },
    async entries(name) {
      return [...store(name).values()].map((value) => structuredClone(value));
    },
    async clear() {
      stores.clear();
    }
  };
}

/**
 * The browser adapter: one database, three stores. A transaction per call, because the page
 * writes one row per change and batching would add a lifecycle to reason about for no gain.
 */
export function indexedDbRowAdapter() {
  let opening = null;

  function createStores(database) {
    for (const name of [ROW_STORE, PENDING_STORE, META_STORE]) {
      if (!database.objectStoreNames.contains(name)) {
        database.createObjectStore(name, { keyPath: 'key' });
      }
    }
  }

  function open() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(ROW_DB, ROW_DB_VERSION);
      request.onupgradeneeded = () => createStores(request.result);
      request.onsuccess = () => {
        const database = request.result;
        /* A database created by an older build, or by a probe that asked for it without naming
           a store, is at the same version but missing one. Open one version higher and add it. */
        if ([ROW_STORE, PENDING_STORE, META_STORE].every((name) => database.objectStoreNames.contains(name))) {
          resolve(database);
          return;
        }
        const nextVersion = database.version + 1;
        database.close();
        const upgrade = indexedDB.open(ROW_DB, nextVersion);
        upgrade.onupgradeneeded = () => createStores(upgrade.result);
        upgrade.onsuccess = () => resolve(upgrade.result);
        upgrade.onerror = () => reject(upgrade.error);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('bookmarks: the row store is blocked by another tab'));
    });
    return opening;
  }

  async function run(name, mode, action) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(name, mode);
      const store = transaction.objectStore(name);
      let result;
      try {
        result = action(store);
      } catch (error) {
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('bookmarks: the row store aborted'));
    });
  }

  function requestValue(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
  }

  return {
    async get(name, key) {
      const database = await open();
      return requestValue(database.transaction(name, 'readonly').objectStore(name).get(key));
    },
    async put(name, value) {
      await run(name, 'readwrite', (store) => store.put(value));
    },
    async delete(name, key) {
      await run(name, 'readwrite', (store) => store.delete(key));
    },
    async entries(name) {
      const database = await open();
      return requestValue(database.transaction(name, 'readonly').objectStore(name).getAll());
    },
    async clear() {
      for (const name of [ROW_STORE, PENDING_STORE, META_STORE]) {
        await run(name, 'readwrite', (store) => store.clear());
      }
    }
  };
}
