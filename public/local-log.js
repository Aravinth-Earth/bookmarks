/**
 * The device's store for the activity log.
 *
 * The same IndexedDB database the vault and the pictures use, under one key of its own, so a cleared device clears it
 * with everything else. A store that cannot open is not an error the page reports: the log is an explanation, and its
 * absence changes nothing about the vault or the counts.
 */

const DB_NAME = 'bookmarks';
const DB_VERSION = 1;
const STORE = 'vault';
const LOG_KEY = 'activity-log';

function openDatabase(indexedDb) {
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('log: the store did not open'));
  });
}

export function createLocalLog({ indexedDB: provider = globalThis.indexedDB } = {}) {
  let database = null;

  async function db() {
    if (!provider) throw new Error('log: this browser has no IndexedDB');
    if (database === null) database = await openDatabase(provider);
    return database;
  }

  async function read() {
    const handle = await db();
    return new Promise((resolve, reject) => {
      const transaction = handle.transaction(STORE, 'readonly');
      const request = transaction.objectStore(STORE).get(LOG_KEY);
      let value = [];
      request.onsuccess = () => {
        value = Array.isArray(request.result) ? request.result : [];
      };
      transaction.oncomplete = () => resolve(value);
      transaction.onerror = () => reject(transaction.error ?? new Error('log: the read failed'));
    });
  }

  async function write(entries) {
    const handle = await db();
    return new Promise((resolve, reject) => {
      const transaction = handle.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).put(entries, LOG_KEY);
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error ?? new Error('log: the write failed'));
    });
  }

  return { read, write, clear: () => write([]) };
}
