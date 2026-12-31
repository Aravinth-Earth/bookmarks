/**
 * The visit log's store — an append-only key-value database in the extension's own origin.
 *
 * `chrome.storage.local` rewrites its whole value on every write and is meant for small settings; a visit per
 * navigation would rewrite a growing object on every page load. The visit log is therefore kept in IndexedDB,
 * which is in every MV3 service worker and stores one key per visit without touching its neighbours.
 *
 * The interface is the same small key-value surface the collector already takes (`get`, `put`, `putMany`, `remove`,
 * `removeMany`, `all`), so the collector stays testable in Node with a plain `Map`.
 */

const DB_NAME = 'bookmarks-visits';
const DB_VERSION = 1;
const STORE = 'kv';

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * The IndexedDB-backed key-value store, or null when the environment has no IndexedDB (Node tests).
 */
export function createIdbPersistent({ indexedDB: provider = globalThis.indexedDB, name = DB_NAME } = {}) {
  if (!provider) return null;

  let opening = null;
  function db() {
    if (opening === null) {
      opening = new Promise((resolve, reject) => {
        const req = provider.open(name, DB_VERSION);
        req.onupgradeneeded = () => {
          const database = req.result;
          if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return opening;
  }

  async function get(key) {
    const database = await db();
    const tx = database.transaction(STORE, 'readonly');
    return request(tx.objectStore(STORE).get(key));
  }

  async function put(key, value) {
    const database = await db();
    const tx = database.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    await done(tx);
  }

  async function putMany(entries) {
    const database = await db();
    const tx = database.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const [key, value] of Object.entries(entries)) store.put(value, key);
    await done(tx);
  }

  async function remove(key) {
    const database = await db();
    const tx = database.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    await done(tx);
  }

  async function removeMany(keys) {
    const database = await db();
    const tx = database.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const key of keys) store.delete(key);
    await done(tx);
  }

  async function all() {
    const database = await db();
    const tx = database.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
    const out = {};
    for (let index = 0; index < keys.length; index += 1) out[keys[index]] = values[index];
    return out;
  }

  return { get, put, putMany, remove, removeMany, all };
}

/** The `chrome.storage.local` adapter, kept for the policy and legacy rows and for environments without IndexedDB. */
export function createStoragePersistent(storage) {
  return {
    async get(key) {
      const all = await storage.get(key);
      return all[key];
    },
    async put(key, value) {
      await storage.set({ [key]: value });
    },
    async putMany(entries) {
      await storage.set(entries);
    },
    async remove(key) {
      await storage.remove(key);
    },
    async removeMany(keys) {
      await storage.remove(keys);
    },
    async all() {
      return storage.get(null);
    }
  };
}
