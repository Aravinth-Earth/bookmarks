/**
 * The vault page's own copy of the visit log.
 *
 * The extension owns the browser-wide log; the page keeps a copy in this origin's IndexedDB so the list, the
 * grouping and the insights are queries over local rows and never a request to the extension. Visits arrive as
 * `{ seq, url, host, visitedMs, private, source }` and are appended once, keyed by `seq`.
 *
 * A visit the page itself makes — a bookmark opened from the list, or one added by hand — has no extension
 * sequence: it is kept in its own store, keyed by its own id, and never moves the extension cursor.
 *
 * Plain text on this device, like the vault's other local records: the page is opened by the phrase, and nothing
 * here is sent anywhere unless the person turns sync on, where the sealed vault travels and this log does not.
 */

const DB_NAME = 'bookmarks-visits';
const DB_VERSION = 2;
const VISITS = 'visits';
const LOCAL = 'local';
const META = 'meta';
const SEQ_KEY = 'seq';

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

function memoryStore() {
  const visits = new Map();
  const locals = new Map();
  let seq = 0;
  return {
    async append(list) {
      for (const visit of list) {
        if (!visit || !Number.isInteger(visit.seq)) continue;
        if (!visits.has(visit.seq)) visits.set(visit.seq, { ...visit });
        if (visit.seq > seq) seq = visit.seq;
      }
    },
    async all() {
      return [...visits.values()].sort((left, right) => left.seq - right.seq);
    },
    async lastSeq() {
      return seq;
    },
    async clear() {
      visits.clear();
      seq = 0;
    },
    async appendLocal(visit) {
      if (!visit || typeof visit.id !== 'string' || visit.id === '') return;
      locals.set(visit.id, { ...visit });
    },
    async localAll() {
      return [...locals.values()].sort((left, right) => left.visitedMs - right.visitedMs);
    },
    async clearLocal() {
      locals.clear();
    }
  };
}

export function createVisitStore({ indexedDB: provider = globalThis.indexedDB, name = DB_NAME } = {}) {
  if (!provider) return memoryStore();

  let opening = null;
  function db() {
    if (opening === null) {
      opening = new Promise((resolve, reject) => {
        const req = provider.open(name, DB_VERSION);
        req.onupgradeneeded = () => {
          const database = req.result;
          if (!database.objectStoreNames.contains(VISITS)) database.createObjectStore(VISITS, { keyPath: 'seq' });
          if (!database.objectStoreNames.contains(LOCAL)) database.createObjectStore(LOCAL, { keyPath: 'id' });
          if (!database.objectStoreNames.contains(META)) database.createObjectStore(META);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return opening;
  }

  return {
    async append(list) {
      const incoming = (Array.isArray(list) ? list : []).filter((visit) => visit && Number.isInteger(visit.seq));
      if (incoming.length === 0) return;
      const database = await db();
      const tx = database.transaction([VISITS, META], 'readwrite');
      const store = tx.objectStore(VISITS);
      const meta = tx.objectStore(META);
      let highest = 0;
      for (const visit of incoming) {
        store.put(visit);
        if (visit.seq > highest) highest = visit.seq;
      }
      if (highest > 0) meta.put(highest, SEQ_KEY);
      await done(tx);
    },

    async all() {
      const database = await db();
      const tx = database.transaction(VISITS, 'readonly');
      const rows = await request(tx.objectStore(VISITS).getAll());
      return rows.sort((left, right) => left.seq - right.seq);
    },

    async lastSeq() {
      const database = await db();
      const tx = database.transaction(META, 'readonly');
      const value = await request(tx.objectStore(META).get(SEQ_KEY));
      return Number.isInteger(value) ? value : 0;
    },

    async clear() {
      const database = await db();
      const tx = database.transaction([VISITS, META], 'readwrite');
      tx.objectStore(VISITS).clear();
      tx.objectStore(META).delete(SEQ_KEY);
      await done(tx);
    },

    /* A visit the page made itself — a bookmark opened from the list or added by hand. */
    async appendLocal(visit) {
      if (!visit || typeof visit.id !== 'string' || visit.id === '') return;
      const database = await db();
      const tx = database.transaction(LOCAL, 'readwrite');
      tx.objectStore(LOCAL).put(visit);
      await done(tx);
    },

    async localAll() {
      const database = await db();
      const tx = database.transaction(LOCAL, 'readonly');
      const rows = await request(tx.objectStore(LOCAL).getAll());
      return rows.sort((left, right) => left.visitedMs - right.visitedMs);
    },

    async clearLocal() {
      const database = await db();
      const tx = database.transaction(LOCAL, 'readwrite');
      tx.objectStore(LOCAL).clear();
      await done(tx);
    }
  };
}
