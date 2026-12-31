/**
 * The vault page's own copy of the visit log.
 *
 * One address, one record: `{ profileId, url, times: [visitedMs, …] }`, keyed `${profileId}|${url}`. A URL visited
 * 800 times is one record with 800 numbers, not 800 copies of the address; the read side flattens the records back
 * into visits, so nothing above this file has to know how they are kept.
 *
 * Plain text on this device, like the vault's other local records: the page is opened by the phrase, and nothing here
 * is sent anywhere unless the person turns sync on, where the sealed vault travels and this log does not.
 */

const DB_NAME = 'bookmarks-visit-log';
/* Version 4 keys an earlier-count row by address and source. Version 3 keyed it by address alone; its rows become
   the legacy aggregate source when the database opens. */
const DB_VERSION = 4;
const LEGACY_AGGREGATE = 'legacy';
const LEGACY_DB = 'bookmarks-visits';
const VISITS = 'visits';
const META = 'meta';
const LEGACY = 'legacy';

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

/** One record's key: the profile and the address. */
export function visitKeyOf(profileId, url) {
  return `${profileId}|${url}`;
}

/** The visits a set of records stands for, oldest first. */
function flatten(records) {
  const out = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record.url !== 'string' || !Array.isArray(record.times)) continue;
    for (const visitedMs of record.times) {
      if (Number.isFinite(visitedMs)) out.push({ url: record.url, visitedMs, profileId: record.profileId });
    }
  }
  return out.sort((left, right) => left.visitedMs - right.visitedMs);
}

/** Gather incoming visits into one record per (profile, url), times sorted and unique. */
function group(incoming) {
  const byKey = new Map();
  for (const visit of Array.isArray(incoming) ? incoming : []) {
    if (!visit || typeof visit.url !== 'string' || !Number.isFinite(visit.visitedMs)) continue;
    const profileId = typeof visit.profileId === 'string' ? visit.profileId : '';
    const key = visitKeyOf(profileId, visit.url);
    if (!byKey.has(key)) byKey.set(key, { profileId, url: visit.url, times: [] });
    byKey.get(key).times.push(visit.visitedMs);
  }
  return byKey;
}

function mergeTimes(existing, added) {
  const all = [...(Array.isArray(existing) ? existing : []), ...added];
  return [...new Set(all)].sort((left, right) => left - right);
}

/**
 * The pre-visit counted rows: one record per address and source (`{url, source, visits, firstSeenAt, lastSeenAt}`),
 * keyed by both. Two devices' counts for one address are two rows whose totals add; two copies of the same device's
 * count share a source and the larger number wins.
 *
 * `source` names where the count came from: `uses:<device>` / `click` / `open` for the counts an old vault document
 * carried, `ext:<device>` for an extension's pre-visit rows, and `legacy` for an aggregate written before sources
 * existed. A row is a total, never a visit: it is kept as one number and never expanded into fabricated times.
 */
export function legacyKeyOf(url, source) {
  return `${url}\u0000${source}`;
}

function legacySourceOf(row) {
  return typeof row?.source === 'string' && row.source !== '' ? row.source : LEGACY_AGGREGATE;
}

export function normaliseLegacyRow(row) {
  if (!row || typeof row !== 'object') return null;
  const url = typeof row.url === 'string' && row.url !== '' ? row.url : null;
  const visits = Number.isInteger(row.visits) && row.visits > 0 ? row.visits : 0;
  if (url === null || visits === 0) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return {
    url,
    source: legacySourceOf(row),
    visits,
    firstSeenAt: typeof row.firstSeenAt === 'string' ? row.firstSeenAt : null,
    lastSeenAt: typeof row.lastSeenAt === 'string' ? row.lastSeenAt : null
  };
}

export function mergeLegacyRow(before, added) {
  const left = normaliseLegacyRow(before);
  const right = normaliseLegacyRow(added);
  if (left === null) return right;
  if (right === null) return left;
  const first = [left.firstSeenAt, right.firstSeenAt].filter(Boolean).sort()[0] ?? null;
  const last = [left.lastSeenAt, right.lastSeenAt].filter(Boolean).sort().pop() ?? null;
  return {
    url: left.url,
    source: left.source,
    visits: Math.max(left.visits, right.visits),
    firstSeenAt: first,
    lastSeenAt: last
  };
}

function memoryStore() {
  const records = new Map();
  const meta = new Map();
  const legacy = new Map();
  return {
    async merge(list) {
      for (const [key, record] of group(list)) {
        const before = records.get(key);
        records.set(key, { ...record, times: mergeTimes(before?.times, record.times) });
      }
    },
    async all() {
      return flatten([...records.values()]);
    },
    async clear() {
      records.clear();
      meta.clear();
      legacy.clear();
    },
    async meta(key) {
      return meta.has(key) ? meta.get(key) : null;
    },
    async setMeta(key, value) {
      meta.set(key, value);
    },
    async legacyAll() {
      return [...legacy.values()].map((row) => ({ ...row }));
    },
    async mergeLegacy(rows) {
      for (const raw of Array.isArray(rows) ? rows : []) {
        const row = normaliseLegacyRow(raw);
        if (row === null) continue;
        const key = legacyKeyOf(row.url, row.source);
        legacy.set(key, mergeLegacyRow(legacy.get(key), row));
      }
    },
    async removeLegacy(entries) {
      for (const entry of Array.isArray(entries) ? entries : [entries]) {
        const row = normaliseLegacyRow({ ...(typeof entry === 'string' ? { url: entry } : entry), visits: 1 });
        if (row !== null) legacy.delete(legacyKeyOf(row.url, row.source));
      }
    }
  };
}

/**
 * Read the pre-dictionary visit database without changing it: its rows are the visits it kept, oldest store first.
 *
 * Returns null when there is no old database, so a caller can tell "no old rows" from "no old store". A browser that
 * cannot list its databases opens the name as before; a store opened only to look is closed without a delete.
 */
async function readLegacyDatabase(provider) {
  if (!provider) return null;
  try {
    if (typeof provider.databases === 'function') {
      const known = await provider.databases();
      if (Array.isArray(known) && !known.some((database) => database?.name === LEGACY_DB)) return null;
    }
  } catch {
    /* A browser without the list is answered by the open below. */
  }

  let legacy = null;
  try {
    legacy = await new Promise((resolve) => {
      const req = provider.open(LEGACY_DB);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  } catch {
    legacy = null;
  }
  if (!legacy) return null;

  const rows = [];
  const names = [...legacy.objectStoreNames];
  if (names.length > 0) {
    try {
      const tx = legacy.transaction(names, 'readonly');
      for (const name of names) {
        if (name === 'meta') continue;
        const values = await request(tx.objectStore(name).getAll());
        for (const value of values) {
          if (!value || typeof value.url !== 'string' || !Number.isFinite(value.visitedMs)) continue;
          try {
            const parsed = new URL(value.url);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
          } catch {
            continue;
          }
          rows.push({ url: value.url, visitedMs: value.visitedMs, ...(value.profileId ? { profileId: value.profileId } : {}) });
        }
      }
    } catch {
      /* an unreadable old store is left where it is; the new log starts from what it has */
    }
  }
  legacy.close();
  return rows;
}

/**
 * The rows the old `bookmarks-visits` database holds, read without folding or deleting it.
 *
 * A backup written before migration needs them beside the visit log it carries; the migration itself reads the same
 * rows through the same reader.
 */
export async function readLegacyVisitRows(provider = globalThis.indexedDB) {
  const rows = await readLegacyDatabase(provider);
  return rows ?? [];
}

/**
 * Drop the old visit database after its rows have been folded and checked. Returns whether the delete request was
 * accepted; a browser that refuses leaves the old rows where they are, which costs a repeated prompt but never the rows.
 */
export async function deleteLegacyVisitDatabase(provider = globalThis.indexedDB) {
  if (!provider) return false;
  let deleted = false;
  try {
    await new Promise((resolve) => {
      const req = provider.deleteDatabase(LEGACY_DB);
      req.onsuccess = () => {
        deleted = true;
        resolve();
      };
      req.onerror = () => resolve();
      /* Another tab still holds the old database: the rows stay, and the next unlock reads and folds them again. */
      req.onblocked = () => resolve();
    });
  } catch {
    return false;
  }
  return deleted;
}

/**
 * Re-key the version 3 earlier-count rows (one per address) as the legacy aggregate source. Runs inside the upgrade
 * transaction: the cursor collects every row first, then the store is cleared and each row written under its new
 * key before the transaction commits, so a refusal leaves the old rows in place.
 */
function migrateLegacyStoreKeys(objectStore) {
  const collected = [];
  const cursorRequest = objectStore.openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) {
      objectStore.clear();
      for (const [key, value] of collected) objectStore.put(value, key);
      return;
    }
    const row = normaliseLegacyRow(cursor.value);
    if (row !== null) collected.push([legacyKeyOf(row.url, row.source), row]);
    cursor.continue();
  };
}

export function createVisitStore({ indexedDB: provider = globalThis.indexedDB, name = DB_NAME } = {}) {
  if (!provider) return memoryStore();

  let opening = null;
  function db() {
    if (opening === null) {
      opening = new Promise((resolve, reject) => {
        const req = provider.open(name, DB_VERSION);
        req.onupgradeneeded = (event) => {
          const database = req.result;
          if (!database.objectStoreNames.contains(VISITS)) database.createObjectStore(VISITS);
          if (!database.objectStoreNames.contains(META)) database.createObjectStore(META);
          if (!database.objectStoreNames.contains(LEGACY)) database.createObjectStore(LEGACY);
          else if (event.oldVersion === 3) migrateLegacyStoreKeys(req.transaction.objectStore(LEGACY));
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return opening;
  }

  const store = {
    /** Add or update: each visit's time is appended to its (profile, url) record, never stored twice. */
    async merge(list) {
      const grouped = [...group(list)];
      if (grouped.length === 0) return;
      const database = await db();
      const tx = database.transaction(VISITS, 'readwrite');
      const objectStore = tx.objectStore(VISITS);
      for (const [key, record] of grouped) {
        const before = await request(objectStore.get(key));
        objectStore.put({ ...record, times: mergeTimes(before?.times, record.times) }, key);
      }
      await done(tx);
    },

    async all() {
      const database = await db();
      const tx = database.transaction(VISITS, 'readonly');
      const records = await request(tx.objectStore(VISITS).getAll());
      return flatten(records);
    },

    async clear() {
      const database = await db();
      const tx = database.transaction([VISITS, META, LEGACY], 'readwrite');
      tx.objectStore(VISITS).clear();
      tx.objectStore(META).clear();
      tx.objectStore(LEGACY).clear();
      await done(tx);
    },

    /** The earlier counted rows kept on this device, one per address and source. */
    async legacyAll() {
      const database = await db();
      const tx = database.transaction(LEGACY, 'readonly');
      const rows = await request(tx.objectStore(LEGACY).getAll());
      return (rows ?? []).map(normaliseLegacyRow).filter(Boolean);
    },

    /** Add or raise a counted row for one source: the larger total wins and the wider date range is kept. */
    async mergeLegacy(rows) {
      const incoming = (Array.isArray(rows) ? rows : []).map(normaliseLegacyRow).filter(Boolean);
      if (incoming.length === 0) return;
      const database = await db();
      const tx = database.transaction(LEGACY, 'readwrite');
      const objectStore = tx.objectStore(LEGACY);
      for (const row of incoming) {
        const key = legacyKeyOf(row.url, row.source);
        const before = await request(objectStore.get(key));
        objectStore.put(mergeLegacyRow(before, row), key);
      }
      await done(tx);
    },

    /** Remove named counted rows (by address and source), leaving every other source in place. */
    async removeLegacy(entries) {
      const list = (Array.isArray(entries) ? entries : [entries])
        .map((entry) => normaliseLegacyRow({ ...(typeof entry === 'string' ? { url: entry } : entry), visits: 1 }))
        .filter(Boolean);
      if (list.length === 0) return;
      const database = await db();
      const tx = database.transaction(LEGACY, 'readwrite');
      const objectStore = tx.objectStore(LEGACY);
      for (const row of list) objectStore.delete(legacyKeyOf(row.url, row.source));
      await done(tx);
    },

    /** Small device-local bookkeeping beside the log: how far sync has sent and read. */
    async meta(key) {
      const database = await db();
      const tx = database.transaction(META, 'readonly');
      const value = await request(tx.objectStore(META).get(key));
      return value ?? null;
    },

    async setMeta(key, value) {
      const database = await db();
      const tx = database.transaction(META, 'readwrite');
      tx.objectStore(META).put(value, key);
      await done(tx);
    }
  };
  return store;
}
