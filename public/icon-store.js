/**
 * The device's own store for the pictures the vault no longer carries.
 *
 * It is the same IndexedDB database the vault uses, with keys of its own (`icon:<host>`, `collected:<host>`, `tries`),
 * so one clear still empties both and nothing needs a second origin or a second quota. Failures are silent by design: a
 * device that cannot store a picture draws a lettered tile, which is what every device draws before it has fetched one.
 */

const DB_NAME = 'bookmarks';
const DB_VERSION = 1;
const STORE = 'vault';
const PREFIX = 'icon:';
const COLLECTED_PREFIX = 'collected:';
const TRIES_KEY = 'icon-tries';

/** A bare IndexedDB handle, resolving once the store is open. */
function openDatabase(indexedDb) {
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('icons: the store did not open'));
    request.onblocked = () => reject(new Error('icons: the store is blocked'));
  });
}

export function createIconStore({ indexedDB: provider = globalThis.indexedDB } = {}) {
  let database = null;

  async function db() {
    if (!provider) throw new Error('icons: this browser has no IndexedDB');
    if (database === null) database = await openDatabase(provider);
    return database;
  }

  async function run(mode, work) {
    const handle = await db();
    return new Promise((resolve, reject) => {
      const transaction = handle.transaction(STORE, mode);
      const store = transaction.objectStore(STORE);
      let out;
      try {
        out = work(store);
      } catch (error) {
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(out);
      transaction.onerror = () => reject(transaction.error ?? new Error('icons: the write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('icons: the write was abandoned'));
    });
  }

  const readAll = (prefix) => run('readonly', (store) => {
    const values = new Map();
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (String(cursor.key).startsWith(prefix)) values.set(String(cursor.key).slice(prefix.length), cursor.value);
      cursor.continue();
    };
    return values;
  });

  return {
    /** Every picture this device holds, by hostname. */
    icons: () => readAll(PREFIX),
    collected: () => readAll(COLLECTED_PREFIX),
    tries: async () => (await run('readonly', (store) => {
      const request = store.get(TRIES_KEY);
      let value = {};
      request.onsuccess = () => {
        value = request.result && typeof request.result === 'object' ? request.result : {};
      };
      return { get: () => value, request };
    })).get(),

    /**
     * Record pictures without deleting a host the caller did not mention.
     *
     * A caller can hold an intentionally narrowed view: an icon merged with a freshly pulled
     * document, or a sweep in progress. Deleting every key absent from that view is what made one
     * sync erase the device's whole picture cache. Removal is `clear()`, which is explicit.
     */
    async remember({ icons = {}, collected = {}, tries = {} } = {}) {
      await run('readwrite', (store) => {
        for (const [host, uri] of Object.entries(icons)) store.put(uri, PREFIX + host);
        for (const [host, uri] of Object.entries(collected)) store.put(uri, COLLECTED_PREFIX + host);
        store.put(tries, TRIES_KEY);
        return null;
      }).catch(() => null);
    },

    async clear() {
      const icons = await readAll(PREFIX).catch(() => new Map());
      const collected = await readAll(COLLECTED_PREFIX).catch(() => new Map());
      await run('readwrite', (store) => {
        for (const host of icons.keys()) store.delete(PREFIX + host);
        for (const host of collected.keys()) store.delete(COLLECTED_PREFIX + host);
        store.delete(TRIES_KEY);
        return null;
      }).catch(() => null);
    }
  };
}
