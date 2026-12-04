/**
 * Bookmarks — the encrypted row model that replaces the one sealed document.
 *
 * The document is now a set of independently sealed rows. A row has a pseudonymous key derived
 * from the vault's phrase, a client revision, a server sequence and one ciphertext. The server
 * stores the key, the kind, the revision, the sequence and the ciphertext; it never sees the URL,
 * the name, the device label or the count inside.
 *
 * Four kinds exist:
 *
 *   bookmark  one row per bookmark, carrying its metadata and its tombstone (`deletedAt`);
 *   count     one row per bookmark and device, carrying that device's running total;
 *   device    one row per device, carrying when it was first and last seen;
 *   meta      one row for the document's preferences and activity log.
 *
 * A visit writes one count cell, so two devices never write the same cell and a count cannot
 * conflict. Bookmark metadata converges last-write-wins by revision. A delete is a bookmark row
 * with `deletedAt`; count cells are removed only after the retention window.
 *
 * Everything here is pure: it takes keys and records and returns values. Storage, the network and
 * the sequence assignment live elsewhere.
 */

import { openUnpadded, sealUnpadded, toBase64Url } from './crypto.js';

export const ROW_SCHEMA = 1;
export const ROW_KINDS = Object.freeze({
  bookmark: 'bookmark',
  count: 'count',
  device: 'device',
  meta: 'meta'
});
export const ROW_KEY_LENGTH = 43;
/* The same window the document model has always used: six months offline is the trade against a
   tombstone list that grows without bound. */
export const TOMBSTONE_DAYS = 180;

const KIND_SET = new Set(Object.values(ROW_KINDS));
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{8}$/;
const META_NAME_PATTERN = /^[a-z0-9-]{1,32}$/;
const REV_AT_DIGITS = 9;
const REV_SEQ_DIGITS = 4;
const REV_NONCE_DIGITS = 8;
const REV_AT_MAX = 36 ** REV_AT_DIGITS - 1;
const REV_SEQ_MAX = 36 ** REV_SEQ_DIGITS - 1;
const REV_PATTERN = new RegExp(
  `^[0-9a-z]{${REV_AT_DIGITS}}-[0-9a-z]{${REV_SEQ_DIGITS}}-[A-Za-z0-9_-]{${REV_NONCE_DIGITS}}$`
);
const ROW_KEY_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${ROW_KEY_LENGTH}}$`);
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const encoder = new TextEncoder();

function fail(code, message) {
  const error = new Error(`bookmarks: ${message}`);
  error.code = code;
  return error;
}

function isCryptoKey(value) {
  return typeof CryptoKey === 'function' && value instanceof CryptoKey;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertVaultKey(key) {
  if (!isCryptoKey(key) || key.algorithm?.name !== 'AES-GCM') {
    throw fail('INVALID_KEY', 'a row is sealed with the vault key');
  }
}

function assertRowKey(hmacKey) {
  if (!isCryptoKey(hmacKey) || hmacKey.algorithm?.name !== 'HMAC') {
    throw fail('INVALID_KEY', 'a row key needs the row-key HMAC key');
  }
}

function requireId(value, what) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw fail('INVALID_ID', `${what} is one to 128 letters, digits, hyphens or underscores`);
  }
  return value;
}

function isIso(value) {
  return typeof value === 'string' && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

/* ---------------------------------------------------------------------------- revisions */

/**
 * A revision is `<milliseconds base36>-<sequence base36>-<nonce>`.
 *
 * The first two fields are fixed width, so the whole string sorts the same way it compares: a
 * later moment wins, a second edit in the same millisecond wins by its sequence, and the nonce
 * only breaks a tie between two devices. The nonce is generated once per edit, which keeps a
 * retried row byte-for-byte the same revision.
 */
export function makeRevision({ at = Date.now(), seq = 0, nonce } = {}) {
  if (!Number.isInteger(at) || at < 0 || at > REV_AT_MAX) {
    throw fail('INVALID_REVISION', 'a revision moment is a non-negative whole number');
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > REV_SEQ_MAX) {
    throw fail('INVALID_REVISION', 'a revision sequence is a non-negative whole number');
  }
  const tail = nonce ?? randomNonce();
  if (typeof tail !== 'string' || !NONCE_PATTERN.test(tail)) {
    throw fail('INVALID_REVISION', 'a revision nonce is eight base64url characters');
  }
  return `${at.toString(36).padStart(REV_AT_DIGITS, '0')}-${seq
    .toString(36)
    .padStart(REV_SEQ_DIGITS, '0')}-${tail}`;
}

function randomNonce() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(6)));
}

export function parseRevision(revision) {
  if (typeof revision !== 'string' || !REV_PATTERN.test(revision)) {
    throw fail('INVALID_REVISION', 'a revision is nine base36 digits, four base36 digits and a nonce');
  }
  const [at, seq, nonce] = revision.split('-');
  return { at: parseInt(at, 36), seq: parseInt(seq, 36), nonce };
}

/** Negative, zero or positive as `left` is before, equal to or after `right`. */
export function compareRevisions(left, right) {
  const a = parseRevision(left);
  const b = parseRevision(right);
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.nonce !== b.nonce) return a.nonce < b.nonce ? -1 : 1;
  return 0;
}

/**
 * The next revision for one device.
 *
 * The clock is pushed forward to the last revision, so a clock that steps backwards cannot make
 * this device's next edit lose to its own previous one. The sequence rises inside one
 * millisecond; a sequence overflow moves the moment by one.
 */
export function nextRevision(previous, now = Date.now) {
  const moment = typeof now === 'function' ? now() : now;
  if (!Number.isInteger(moment) || moment < 0) {
    throw fail('INVALID_REVISION', 'a revision moment is a non-negative whole number');
  }
  if (!previous) return makeRevision({ at: moment, seq: 0 });
  const last = parseRevision(previous);
  let at = Math.max(moment, last.at);
  let seq = at === last.at ? last.seq + 1 : 0;
  if (seq > REV_SEQ_MAX) {
    at += 1;
    seq = 0;
  }
  return makeRevision({ at, seq });
}

/* ---------------------------------------------------------------------------- row keys */

function rowLabel(kind, subject) {
  switch (kind) {
    case ROW_KINDS.bookmark:
      return `bookmark:${requireId(subject?.id, 'a bookmark id')}`;
    case ROW_KINDS.count:
      return `count:${requireId(subject?.id, 'a bookmark id')}:${requireId(
        subject?.device,
        'a device id'
      )}`;
    case ROW_KINDS.device:
      return `device:${requireId(subject?.device, 'a device id')}`;
    case ROW_KINDS.meta: {
      const name = subject?.name ?? 'document';
      if (typeof name !== 'string' || !META_NAME_PATTERN.test(name)) {
        throw fail('INVALID_ROW', 'a meta row has a short lowercase name');
      }
      return `meta:${name}`;
    }
    default:
      throw fail('INVALID_ROW', `"${kind}" is not a row kind`);
  }
}

/**
 * The pseudonym the server stores a row under: HMAC-SHA256 of the row's label.
 *
 * `hmacKey` is the row-key HMAC derived from the phrase (a sibling of the vault key, never sent),
 * so two accounts with the same URL still get different keys and the server cannot test a guessed
 * URL against one. The label names the kind and the subject; the count label includes the device
 * so each device owns a cell the others never write.
 */
export async function rowKeyFor(hmacKey, kind, subject = {}) {
  assertRowKey(hmacKey);
  const signature = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(rowLabel(kind, subject)));
  return toBase64Url(new Uint8Array(signature));
}

/**
 * The associated data of one row.
 *
 * It binds the row's key, kind and revision into the GCM tag. Moving the ciphertext to another
 * row, another kind or another revision makes it fail to open; the server can reorder rows but
 * cannot relabel them.
 */
export function rowAssociated(kind, key, revision) {
  return `bookmarks-row:${ROW_SCHEMA}\n${kind}\n${key}\n${revision}`;
}

function subjectFor(kind, payload) {
  switch (kind) {
    case ROW_KINDS.bookmark:
      return { id: payload.id };
    case ROW_KINDS.count:
      return { id: payload.id, device: payload.device };
    case ROW_KINDS.device:
      return { device: payload.device };
    case ROW_KINDS.meta:
      return { name: 'document' };
    default:
      throw fail('INVALID_ROW', `"${kind}" is not a row kind`);
  }
}

/* ---------------------------------------------------------------------------- payloads */

function assertBookmarkPayload(payload) {
  if (!isObject(payload)) throw fail('INVALID_ROW', 'a bookmark row carries an object');
  requireId(payload.id, 'a bookmark id');
  if (typeof payload.url !== 'string' || payload.url === '') {
    throw fail('INVALID_ROW', 'a bookmark row carries a URL');
  }
  let parsed;
  try {
    parsed = new URL(payload.url);
  } catch {
    throw fail('INVALID_ROW', 'a bookmark row carries a URL that parses');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw fail('INVALID_ROW', 'a bookmark row carries an http or https URL');
  }
  if (payload.name !== undefined && typeof payload.name !== 'string') {
    throw fail('INVALID_ROW', 'a bookmark name is text');
  }
  if (typeof payload.name === 'string' && payload.name.length > 120) {
    throw fail('INVALID_ROW', 'a bookmark name is at most 120 characters');
  }
  if (!isIso(payload.createdAt) || !isIso(payload.updatedAt)) {
    throw fail('INVALID_ROW', 'a bookmark row carries created and updated stamps');
  }
  if (payload.deletedAt !== undefined && payload.deletedAt !== null && !isIso(payload.deletedAt)) {
    throw fail('INVALID_ROW', 'a tombstone carries the moment it was deleted');
  }
  for (const key of ['pinned', 'hideLabel']) {
    if (payload[key] !== undefined && typeof payload[key] !== 'boolean') {
      throw fail('INVALID_ROW', `${key} is true or false`);
    }
  }
  if (payload.search !== undefined && typeof payload.search !== 'string') {
    throw fail('INVALID_ROW', 'a hidden search name is text');
  }
  if (payload.icon !== undefined && payload.icon !== null && typeof payload.icon !== 'string') {
    throw fail('INVALID_ROW', 'a bookmark picture is a data URI or null');
  }
  if (
    payload.color !== undefined &&
    payload.color !== null &&
    !/^#[0-9a-f]{6}$/i.test(payload.color)
  ) {
    throw fail('INVALID_ROW', 'a bookmark colour is #rrggbb or null');
  }
}

function assertCountPayload(payload) {
  if (!isObject(payload)) throw fail('INVALID_ROW', 'a count row carries an object');
  requireId(payload.id, 'a bookmark id');
  requireId(payload.device, 'a device id');
  if (!Number.isInteger(payload.n) || payload.n < 0) {
    throw fail('INVALID_ROW', 'a count is a whole number, zero or more');
  }
  if (payload.at !== undefined && payload.at !== null && !isIso(payload.at)) {
    throw fail('INVALID_ROW', 'a count moment is a timestamp');
  }
}

function assertDevicePayload(payload) {
  if (!isObject(payload)) throw fail('INVALID_ROW', 'a device row carries an object');
  requireId(payload.device, 'a device id');
  if (!isIso(payload.createdAt)) throw fail('INVALID_ROW', 'a device row carries a created stamp');
  if (payload.lastSeenAt !== undefined && payload.lastSeenAt !== null && !isIso(payload.lastSeenAt)) {
    throw fail('INVALID_ROW', 'a device last-seen moment is a timestamp');
  }
  if (payload.label !== undefined && payload.label !== null) {
    if (typeof payload.label !== 'string' || payload.label.length > 120) {
      throw fail('INVALID_ROW', 'a device label is at most 120 characters');
    }
  }
}

function assertMetaPayload(payload) {
  if (!isObject(payload)) throw fail('INVALID_ROW', 'a meta row carries an object');
  if (payload.prefs !== undefined && !isObject(payload.prefs)) {
    throw fail('INVALID_ROW', 'meta preferences are an object');
  }
  if (payload.activity !== undefined && !Array.isArray(payload.activity)) {
    throw fail('INVALID_ROW', 'meta activity is a list');
  }
  if (payload.prefs === undefined && payload.activity === undefined) {
    throw fail('INVALID_ROW', 'a meta row carries preferences, activity or both');
  }
}

function assertPayload(kind, payload) {
  if (kind === ROW_KINDS.bookmark) assertBookmarkPayload(payload);
  else if (kind === ROW_KINDS.count) assertCountPayload(payload);
  else if (kind === ROW_KINDS.device) assertDevicePayload(payload);
  else if (kind === ROW_KINDS.meta) assertMetaPayload(payload);
  else throw fail('INVALID_ROW', `"${kind}" is not a row kind`);
}

function assertRow(row) {
  if (!isObject(row)) throw fail('INVALID_ROW', 'a row is an object');
  if (row.v !== ROW_SCHEMA) throw fail('INVALID_ROW', `a row is schema ${ROW_SCHEMA}`);
  if (!KIND_SET.has(row.kind)) throw fail('INVALID_ROW', `"${row.kind}" is not a row kind`);
  if (typeof row.key !== 'string' || !ROW_KEY_PATTERN.test(row.key)) {
    throw fail('INVALID_ROW', 'a row key is 43 base64url characters');
  }
  parseRevision(row.rev);
  if (typeof row.iv !== 'string' || typeof row.ct !== 'string') {
    throw fail('INVALID_ROW', 'a row carries an iv and a ct');
  }
  if (row.seq !== undefined && (!Number.isInteger(row.seq) || row.seq < 0)) {
    throw fail('INVALID_ROW', 'a row sequence is a whole number, zero or more');
  }
}

/* ---------------------------------------------------------------------------- seal / open */

/**
 * Seal one row. `seq` is the server's order when the row has one; a client-created row carries
 * zero until the server assigns it.
 */
export async function sealRow({ vaultKey, hmacKey, kind, rev, payload, seq = 0 }) {
  assertVaultKey(vaultKey);
  assertRowKey(hmacKey);
  assertPayload(kind, payload);
  if (!Number.isInteger(seq) || seq < 0) throw fail('INVALID_ROW', 'a row sequence is zero or more');
  parseRevision(rev);

  const key = await rowKeyFor(hmacKey, kind, subjectFor(kind, payload));
  const sealed = await sealUnpadded(vaultKey, payload, rowAssociated(kind, key, rev));
  return { v: ROW_SCHEMA, kind, key, rev, seq, iv: sealed.iv, ct: sealed.ct };
}

/**
 * Open one row and return its payload.
 *
 * The associated data is checked by GCM and the subject is checked a second time: a row whose
 * ciphertext opens under a key but whose payload names another bookmark or device is refused,
 * because a server that swaps two rows with the same revision must not be able to relabel one.
 */
export async function openRow({ vaultKey, hmacKey, row }) {
  assertVaultKey(vaultKey);
  assertRowKey(hmacKey);
  assertRow(row);

  const payload = await openUnpadded(
    vaultKey,
    { iv: row.iv, ct: row.ct },
    rowAssociated(row.kind, row.key, row.rev)
  );
  assertPayload(row.kind, payload);

  const expected = await rowKeyFor(hmacKey, row.kind, subjectFor(row.kind, payload));
  if (expected !== row.key) {
    throw fail('INVALID_ROW', 'a row key does not name the subject it carries');
  }
  return payload;
}

function pickBookmark(bookmark) {
  const payload = {
    id: bookmark.id,
    url: bookmark.url,
    name: bookmark.name ?? '',
    createdAt: bookmark.createdAt,
    updatedAt: bookmark.updatedAt
  };
  if (bookmark.deletedAt !== undefined && bookmark.deletedAt !== null) {
    payload.deletedAt = bookmark.deletedAt;
  }
  for (const key of ['pinned', 'hideLabel', 'search', 'icon', 'color']) {
    if (bookmark[key] !== undefined) payload[key] = bookmark[key];
  }
  return payload;
}

export async function makeBookmarkRow({ vaultKey, hmacKey, rev, bookmark }) {
  return sealRow({
    vaultKey,
    hmacKey,
    kind: ROW_KINDS.bookmark,
    rev,
    payload: pickBookmark(bookmark)
  });
}

export async function makeCountRow({ vaultKey, hmacKey, rev, id, device, n, at }) {
  const payload = { id, device, n };
  if (at !== undefined) payload.at = at;
  return sealRow({ vaultKey, hmacKey, kind: ROW_KINDS.count, rev, payload });
}

export async function makeDeviceRow({ vaultKey, hmacKey, rev, device, createdAt, lastSeenAt, label }) {
  const payload = { device, createdAt };
  if (lastSeenAt !== undefined) payload.lastSeenAt = lastSeenAt;
  if (label !== undefined) payload.label = label;
  return sealRow({ vaultKey, hmacKey, kind: ROW_KINDS.device, rev, payload });
}

export async function makeMetaRow({ vaultKey, hmacKey, rev, prefs, activity }) {
  const payload = {};
  if (prefs !== undefined) payload.prefs = prefs;
  if (activity !== undefined) payload.activity = activity;
  return sealRow({ vaultKey, hmacKey, kind: ROW_KINDS.meta, rev, payload });
}

/* ---------------------------------------------------------------------------- merge */

/**
 * The newer of two records for the same row.
 *
 * A revision is unique to one edit, so this is last-write-wins on the metadata. Equal revisions
 * only happen if a row was duplicated; the larger key is kept so every client makes the same
 * choice.
 */
export function mergeBookmarkRecords(left, right) {
  const order = compareRevisions(left.rev, right.rev);
  if (order !== 0) return order > 0 ? left : right;
  return left.key >= right.key ? left : right;
}

export function isDeleted(record) {
  return record?.payload?.deletedAt !== undefined && record.payload.deletedAt !== null;
}

/**
 * The winning record for each bookmark id, tombstones included.
 *
 * A tombstone is a bookmark record like any other; keeping the winner in one place lets a caller
 * that needs to know whether a bookmark was deleted (and when) read the same answer the list does.
 */
export function bookmarkRecordsById(records) {
  const winners = new Map();
  for (const record of records) {
    if (!record || !isObject(record.payload)) continue;
    const id = record.payload.id;
    if (typeof id !== 'string') continue;
    const seen = winners.get(id);
    winners.set(id, seen ? mergeBookmarkRecords(seen, record) : record);
  }
  return winners;
}

/**
 * The visible bookmark records: one per id, the newest revision, tombstones filtered out.
 *
 * This is the rule a list draws from. A deleted row stays in the store as a tombstone until its
 * retention ends; it is never returned here.
 */
export function visibleBookmarkRecords(records) {
  return [...bookmarkRecordsById(records).values()].filter((record) => !isDeleted(record));
}

/**
 * Merge two cells for one bookmark and one device.
 *
 * The count is the larger number, not the newer revision: a retried cell with an older revision
 * cannot lower a count, and a device that lost its local counter cannot erase what the server
 * already saw. The winning revision is the newer one, so the next push is the row the server
 * keeps. Two different subjects are a programming error, not a merge.
 */
export function mergeCountRecords(left, right) {
  if (left.payload.id !== right.payload.id || left.payload.device !== right.payload.device) {
    throw fail('INVALID_ROW', 'only the same bookmark and device can merge a count');
  }
  const winner = compareRevisions(left.rev, right.rev) >= 0 ? left : right;
  const n = Math.max(left.payload.n, right.payload.n);
  if (winner.payload.n === n) return winner;
  return { ...winner, payload: { ...winner.payload, n } };
}

/** The sum of the count cells, optionally for one bookmark. The server never computes this. */
export function totalCount(records, id) {
  let total = 0;
  for (const record of records) {
    if (!record || !isObject(record.payload)) continue;
    if (id !== undefined && record.payload.id !== id) continue;
    if (Number.isInteger(record.payload.n) && record.payload.n > 0) total += record.payload.n;
  }
  return total;
}

export function mergeDeviceRecords(left, right) {
  return compareRevisions(left.rev, right.rev) >= 0 ? left : right;
}

export function mergeMetaRecords(left, right) {
  return compareRevisions(left.rev, right.rev) >= 0 ? left : right;
}

/** Whether a tombstone has outlived the window in which it must be kept. */
export function tombstoneExpired(record, now = Date.now) {
  if (!isDeleted(record)) return false;
  const moment = typeof now === 'function' ? now() : now;
  const deletedAt = Date.parse(record.payload.deletedAt);
  return Number.isNaN(deletedAt) || moment - deletedAt > TOMBSTONE_DAYS * 24 * 60 * 60 * 1000;
}

/** Drop tombstones that have outlived their window; keep every live record. */
export function pruneDeletedRecords(records, now = Date.now) {
  return records.filter((record) => !isDeleted(record) || !tombstoneExpired(record, now));
}

/**
 * Drop the count cells whose bookmark tombstone has outlived the window.
 *
 * The cells must stay while the tombstone does: a device that returns inside the window has to
 * see the deletion and the counts that belong to it, and only then are both removed. A later
 * re-add is a bookmark record with a higher revision, so it wins over the tombstone and its
 * cells stay.
 */
export function pruneCountRecords(counts, bookmarkRecords, now = Date.now) {
  const expired = new Set();
  for (const [id, record] of bookmarkRecordsById(bookmarkRecords)) {
    if (isDeleted(record) && tombstoneExpired(record, now)) expired.add(id);
  }
  if (expired.size === 0) return counts;
  return counts.filter((record) => !expired.has(record.payload.id));
}
