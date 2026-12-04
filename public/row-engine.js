/**
 * The page's v2 engine: diff a document into rows, apply the server's rows back, and rebuild the
 * document the rest of the app already renders.
 *
 * The UI keeps its v1 document shape. This module is the thin adapter: `capture` turns local
 * changes into rows, `applyServer` merges rows that arrived, and `document` assembles the shape the
 * list and Settings read. Nothing here touches the network or IndexedDB; `row-store.js` does.
 */

import { documentForSeal } from './sealed-copy.js';
import { LEGACY_DEVICE, normalizeUrl, useCount } from './bookmarks.js';
import {
  ROW_KINDS,
  bookmarkRecordsById,
  compareRevisions,
  isDeleted,
  makeBookmarkRow,
  makeCountRow,
  makeDeviceRow,
  makeMetaRow,
  mergeBookmarkRecords,
  mergeCountRecords,
  mergeDeviceRecords,
  mergeMetaRecords,
  nextRevision,
  openRow,
  visibleBookmarkRecords
} from './records.js';

const EMPTY_DOCUMENT = Object.freeze({
  schema: 1,
  bookmarks: [],
  tombstones: [],
  activity: [],
  prefs: { iconOnly: false }
});

function laterIso(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  return left >= right ? left : right;
}

function payloadOfBookmark(bookmark) {
  const payload = {
    id: bookmark.id,
    url: bookmark.url,
    name: bookmark.name ?? '',
    createdAt: bookmark.createdAt,
    updatedAt: bookmark.updatedAt,
    pinned: Boolean(bookmark.pinned),
    hideLabel: Boolean(bookmark.hideLabel)
  };
  if (typeof bookmark.search === 'string' && bookmark.search !== '') payload.search = bookmark.search;
  if (bookmark.color !== undefined && bookmark.color !== null) payload.color = bookmark.color;
  if (bookmark.deletedAt !== undefined && bookmark.deletedAt !== null) payload.deletedAt = bookmark.deletedAt;
  return payload;
}

function sameMetadata(left, right) {
  return (
    left.url === right.url &&
    (left.name ?? '') === (right.name ?? '') &&
    left.createdAt === right.createdAt &&
    Boolean(left.pinned) === Boolean(right.pinned) &&
    Boolean(left.hideLabel) === Boolean(right.hideLabel) &&
    (left.search ?? '') === (right.search ?? '') &&
    (left.color ?? null) === (right.color ?? null) &&
    (left.deletedAt ?? null) === (right.deletedAt ?? null)
  );
}

/** What this device's own cell should say, including a click the list counted without a device. */
function ownCount(bookmark, device) {
  const uses = bookmark.uses && typeof bookmark.uses === 'object' ? bookmark.uses : {};
  let elsewhere = 0;
  for (const [slot, count] of Object.entries(uses)) {
    if (slot !== device && Number.isInteger(count)) elsewhere += count;
  }
  /* An older document can carry the legacy number as `openCount` instead of a `legacy` slot. It
     is the same cell, so it is subtracted once here rather than counted again as this device's. */
  const legacy = legacyCount(bookmark);
  if (!Number.isInteger(uses[LEGACY_DEVICE]) && legacy > 0) elsewhere += legacy;
  return Math.max(0, useCount(bookmark) - elsewhere);
}

function legacyCount(bookmark) {
  const uses = bookmark.uses && typeof bookmark.uses === 'object' ? bookmark.uses : {};
  if (Number.isInteger(uses[LEGACY_DEVICE])) return uses[LEGACY_DEVICE];
  return Number.isInteger(bookmark.openCount) ? bookmark.openCount : 0;
}

/** The v1 aggregate a migration has to preserve: the unnamed clicks plus any legacy slot. */
function migrationLegacyCount(bookmark) {
  const clicks = Number.isInteger(bookmark.clickCount) ? bookmark.clickCount : 0;
  return legacyCount(bookmark) + clicks;
}

/**
 * Build the v1 document from rows. Icons, the activity log and the icon-retry map are this
 * device's and live outside the rows, so they are not part of this shape.
 */
export function documentFromRecords(records, { device } = {}) {
  const bookmarks = records.filter((record) => record.kind === ROW_KINDS.bookmark);
  const counts = records.filter((record) => record.kind === ROW_KINDS.count);
  const meta = records.find((record) => record.kind === ROW_KINDS.meta);

  const byId = bookmarkRecordsById(bookmarks);
  const countsById = new Map();
  for (const record of counts) {
    const id = record.payload?.id;
    if (typeof id !== 'string') continue;
    if (!countsById.has(id)) countsById.set(id, []);
    countsById.get(id).push(record);
  }

  const visible = visibleBookmarkRecords(bookmarks)
    .map((record) => {
      const payload = record.payload;
      let parsed;
      try {
        parsed = normalizeUrl(payload.url);
      } catch {
        return null;
      }
      const cells = countsById.get(payload.id) ?? [];
      let clickCount = 0;
      const uses = {};
      for (const cell of cells) {
        const slot = cell.payload.device;
        const count = cell.payload.n;
        if (!Number.isInteger(count) || count <= 0) continue;
        /* A legacy cell is a cell like any other: keeping it under its own slot lets the next
           capture tell it apart from a click this device made, so it is never counted twice. */
        uses[slot] = (uses[slot] ?? 0) + count;
      }
      let lastClickedAt = payload.lastClickedAt ?? null;
      for (const cell of cells) lastClickedAt = laterIso(lastClickedAt, cell.payload.at);

      return {
        id: payload.id,
        url: parsed.url,
        hostname: parsed.hostname,
        origin: parsed.origin,
        name: payload.name ?? '',
        search: payload.search ?? '',
        clickCount,
        uses,
        pinned: Boolean(payload.pinned),
        hideLabel: Boolean(payload.hideLabel),
        icon: null,
        color: payload.color ?? null,
        createdAt: payload.createdAt,
        updatedAt: payload.updatedAt,
        lastClickedAt
      };
    })
    .filter(Boolean);

  const tombstones = [];
  for (const [id, record] of byId) {
    if (isDeleted(record)) tombstones.push({ id, deletedAt: record.payload.deletedAt });
  }

  return {
    schema: 1,
    bookmarks: visible,
    tombstones,
    activity: [],
    prefs: meta?.payload?.prefs ?? { iconOnly: false }
  };
}

/** A stable rendering of the fields a row carries; used to tell whether a merge changed anything. */
function canonical(document) {
  const sealed = documentForSeal(document ?? EMPTY_DOCUMENT);
  const bookmarks = [...(sealed.bookmarks ?? [])].sort((left, right) =>
    String(left.id).localeCompare(String(right.id))
  );
  const tombstones = [...(sealed.tombstones ?? [])].sort((left, right) =>
    String(left.id).localeCompare(String(right.id))
  );
  return JSON.stringify({ bookmarks, tombstones, prefs: sealed.prefs ?? {} });
}

function maxRevision(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  return compareRevisions(left, right) >= 0 ? left : right;
}

/**
 * One account's row engine.
 *
 * `vault` is `createRowStore(...)`, `vaultKey` and `hmacKey` are the phrase's keys, `device` is
 * this profile's count slot. `now` is injectable so a test can name a revision moment.
 */
export function createRowEngine({ vault, vaultKey, hmacKey, device, now = Date.now }) {
  if (!vault) throw new Error('bookmarks: the row engine needs a row store');
  if (typeof device !== 'string' || device === '') {
    throw new Error('bookmarks: the row engine needs this device');
  }

  const records = new Map();
  let mirror = null;
  let lastRev = null;

  function recordOf(row, payload) {
    return {
      key: row.key,
      kind: row.kind,
      rev: row.rev,
      seq: row.seq ?? 0,
      payload
    };
  }

  async function hydrate() {
    const rows = await vault.allRows();
    records.clear();
    lastRev = null;
    for (const row of rows) {
      const payload = await openRow({ vaultKey, hmacKey, row });
      const record = recordOf(row, payload);
      records.set(record.key, record);
      lastRev = maxRevision(lastRev, record.rev);
    }
    mirror = rows.length === 0 ? null : documentFromRecords([...records.values()], { device });
    return mirror;
  }

  function openBookmarkRows() {
    return [...records.values()].filter((record) => record.kind === ROW_KINDS.bookmark);
  }

  function openCountRows() {
    return [...records.values()].filter((record) => record.kind === ROW_KINDS.count);
  }

  function metaRecord() {
    return [...records.values()].find((record) => record.kind === ROW_KINDS.meta) ?? null;
  }

  function deviceRecord() {
    return [...records.values()].find((record) => record.kind === ROW_KINDS.device) ?? null;
  }

  /**
   * Turn the difference between the document in hand and the rows already held into pending rows.
   *
   * A click is the important case: the list raises `clickCount`, `ownCount` folds it into this
   * device's cell, and the bookmark row does not change because `updatedAt` and `lastClickedAt`
   * are not part of the metadata comparison.
   */
  async function capture(document, { migrate = false } = {}) {
    const current = documentForSeal(document ?? EMPTY_DOCUMENT);
    const moment = typeof now === 'function' ? now() : now;
    const at = new Date(moment).toISOString();
    const queued = [];

    const bookmarkByKey = new Map(openBookmarkRows().map((record) => [record.payload.id, record]));
    const countByKey = new Map(
      openCountRows().map((record) => [`${record.payload.id}:${record.payload.device}`, record])
    );

    async function emit(kind, payload, extra = {}) {
      const rev = nextRevision(lastRev, moment);
      lastRev = rev;
      let row;
      if (kind === ROW_KINDS.bookmark) {
        row = await makeBookmarkRow({ vaultKey, hmacKey, rev, bookmark: payload });
      } else if (kind === ROW_KINDS.count) {
        row = await makeCountRow({ vaultKey, hmacKey, rev, ...payload });
      } else if (kind === ROW_KINDS.device) {
        row = await makeDeviceRow({ vaultKey, hmacKey, rev, ...payload });
      } else if (kind === ROW_KINDS.meta) {
        row = await makeMetaRow({ vaultKey, hmacKey, rev, ...payload });
      } else {
        throw new Error(`bookmarks: cannot capture a ${kind} row`);
      }
      await vault.putRow(row);
      await vault.queue(row);
      const record = recordOf(row, payload);
      records.set(row.key, record);
      queued.push(row);
      if (extra.track === 'bookmark') bookmarkByKey.set(payload.id, record);
      return record;
    }

    for (const bookmark of current.bookmarks ?? []) {
      const existing = bookmarkByKey.get(bookmark.id);
      if (!existing || !sameMetadata(existing.payload, bookmark)) {
        await emit(ROW_KINDS.bookmark, payloadOfBookmark(bookmark), { track: 'bookmark' });
      }
    }

    const tombstones = new Map((current.tombstones ?? []).map((entry) => [entry.id, entry]));
    for (const [id, tombstone] of tombstones) {
      const existing = bookmarkByKey.get(id);
      if (!existing) continue;
      if (existing.payload.deletedAt === tombstone.deletedAt) continue;
      const payload = { ...existing.payload, deletedAt: tombstone.deletedAt, updatedAt: tombstone.deletedAt };
      await emit(ROW_KINDS.bookmark, payload, { track: 'bookmark' });
    }

    for (const bookmark of current.bookmarks ?? []) {
      const uses = bookmark.uses && typeof bookmark.uses === 'object' ? bookmark.uses : {};

      /* A migration reads a v1 document, where `clickCount` is one number that belongs to no
         device. It becomes a `legacy` cell, not this device's: two devices converting the same
         blob must produce the same cell, or the aggregate would be counted twice. */
      if (migrate) {
        for (const [slot, count] of Object.entries(uses)) {
          if (!Number.isInteger(count) || count <= 0) continue;
          const key = `${bookmark.id}:${slot}`;
          if (count > (countByKey.get(key)?.payload.n ?? 0)) {
            const record = await emit(ROW_KINDS.count, {
              id: bookmark.id,
              device: slot,
              n: count,
              ...(bookmark.lastClickedAt ? { at: bookmark.lastClickedAt } : {})
            });
            countByKey.set(key, record);
          }
        }

        const legacy = migrationLegacyCount(bookmark);
        const legacyKey = `${bookmark.id}:${LEGACY_DEVICE}`;
        if (legacy > (countByKey.get(legacyKey)?.payload.n ?? 0)) {
          const record = await emit(ROW_KINDS.count, {
            id: bookmark.id,
            device: LEGACY_DEVICE,
            n: legacy
          });
          countByKey.set(legacyKey, record);
        }
        continue;
      }

      const own = ownCount(bookmark, device);
      const ownKey = `${bookmark.id}:${device}`;
      const ownRecord = countByKey.get(ownKey);
      if (own > (ownRecord?.payload.n ?? 0)) {
        const record = await emit(ROW_KINDS.count, {
          id: bookmark.id,
          device,
          n: own,
          at: bookmark.lastClickedAt ?? bookmark.updatedAt ?? at
        });
        countByKey.set(ownKey, record);
      }

      for (const [slot, count] of Object.entries(uses)) {
        if (slot === device || !Number.isInteger(count) || count <= 0) continue;
        const key = `${bookmark.id}:${slot}`;
        if (count > (countByKey.get(key)?.payload.n ?? 0)) {
          const record = await emit(ROW_KINDS.count, {
            id: bookmark.id,
            device: slot,
            n: count,
            ...(bookmark.lastClickedAt ? { at: bookmark.lastClickedAt } : {})
          });
          countByKey.set(key, record);
        }
      }

      const legacy = legacyCount(bookmark);
      const legacyKey = `${bookmark.id}:${LEGACY_DEVICE}`;
      if (legacy > (countByKey.get(legacyKey)?.payload.n ?? 0)) {
        const record = await emit(ROW_KINDS.count, {
          id: bookmark.id,
          device: LEGACY_DEVICE,
          n: legacy
        });
        countByKey.set(legacyKey, record);
      }
    }

    const prefs = current.prefs ?? { iconOnly: false };
    const meta = metaRecord();
    if (!meta || JSON.stringify(meta.payload.prefs ?? {}) !== JSON.stringify(prefs)) {
      await emit(ROW_KINDS.meta, { prefs });
    }

    if (!deviceRecord()) {
      await emit(ROW_KINDS.device, { device, createdAt: at, lastSeenAt: at });
    }

    mirror = documentFromRecords([...records.values()], { device });
    return queued;
  }

  /**
   * Merge the server's rows into this device and rebuild the document.
   *
   * The same merge rules the model tests name apply here; a row this device already holds with a
   * higher revision is kept and stays queued for the next push.
   */
  async function applyServer(rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      return false;
    }

    const before = canonical(mirror);

    for (const row of rows) {
      const payload = await openRow({ vaultKey, hmacKey, row });
      const incoming = recordOf(row, payload);
      const existing = records.get(row.key);

      let winner = incoming;
      if (existing) {
        if (incoming.kind === ROW_KINDS.bookmark) {
          winner = mergeBookmarkRecords(existing, incoming);
        } else if (incoming.kind === ROW_KINDS.count) {
          winner = mergeCountRecords(existing, incoming);
        } else if (incoming.kind === ROW_KINDS.device) {
          winner = mergeDeviceRecords(existing, incoming);
        } else if (incoming.kind === ROW_KINDS.meta) {
          winner = mergeMetaRecords(existing, incoming);
        }
      }

      const takeIncoming = winner === incoming;
      if (takeIncoming) {
        await vault.putRow(row);
        records.set(row.key, incoming);
        await vault.ack([row.key]);
        lastRev = maxRevision(lastRev, incoming.rev);
      } else {
        lastRev = maxRevision(lastRev, existing.rev);
      }
    }

    mirror = documentFromRecords([...records.values()], { device });
    return canonical(mirror) !== before;
  }

  return {
    hydrate,
    capture,
    applyServer,
    async pending() {
      return vault.pendingRows();
    },
    async pendingCount() {
      return vault.pendingCount();
    },
    async ack(keys) {
      await vault.ack(keys);
    },
    async seq() {
      return vault.seq();
    },
    async setSeq(seq) {
      await vault.setSeq(seq);
    },
    document() {
      return mirror ?? EMPTY_DOCUMENT;
    },
    clear() {
      records.clear();
      mirror = null;
      lastRev = null;
      return vault.clear();
    }
  };
}
