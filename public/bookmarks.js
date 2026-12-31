/**
 * Bookmarks — the document, and every operation that changes it.
 *
 * The document is the only thing the vault seals, and every function here is pure: it takes a
 * document and returns a new one. Nothing in this module touches storage, the network or the
 * clock beyond the `now` a caller passes in.
 *
 * `mergeDocuments` is the rule that lets two devices converge without the server ever seeing a
 * bookmark. It is last-write-wins per field, and a deletion is a tombstone that outlives the record it removed.
 * A bookmark is a marker — its address, name, category, pin or colour — and carries no counts: visits are rows of
 * their own, kept beside the document, and every count a view shows is counted from them.
 */

import { siteOf } from './collected.js';

export const SCHEMA = 1;
export const MAX_URL_LENGTH = 2048;
export const MAX_NAME_LENGTH = 120;
/* A category is one short label, not prose: it caps the pill the list draws and the key the
   categories view groups by. */
export const MAX_CATEGORY_LENGTH = 32;
/* How long the field and the filtered list stay as they are after a bookmark is opened from a
   search. A search exists to find one bookmark; once it is open, the filter is no longer what
   the person is reading. */
export const SEARCH_CLEAR_DELAY_MS = 5000;
/* A device offline for longer than this can resurrect a bookmark. Six months is the trade
   against a tombstone list that grows forever. */
export const TOMBSTONE_DAYS = 180;

/* The whole document, as JSON, that still seals inside the hosted copy. The copy is 1,000,000
   ciphertext characters (`ACCOUNT_MAX_CT_CHARS`); a 1 KiB-padded plaintext plus the GCM tag
   becomes 4/3 as many base64url characters, so 750,000 plaintext bytes is the ceiling. The
   envelope and the padding bucket need a little of that, and this leaves a margin. The icon maps
   are trimmed to fit (`fitDocument`), so the seal is never refused for what the pictures took. */
export const FREE_DOCUMENT_BYTES = 740_000;
/* The collected rows' pictures live inside the sealed document, so they need a bound of their
   own against it: how many hosts may keep one, and how many bytes those pictures may take. A
   downscaled icon is about a kilobyte, and a 32px PNG is never larger than a few; 48 entries and
   24,000 bytes is a fifth of the document at worst, and the oldest entry falls first. Without a
   bound, a page that merely looked at a few hundred addresses would fill the vault and make the
   seal the thing that refuses a save. */
export const MAX_COLLECTED_ICONS = 48;
export const MAX_COLLECTED_ICON_BYTES = 24_000;
/* The attempt index is a courtesy too: one digest and one millisecond stamp per host asked in the
   season. It grows with every host a sweep touches, without anyone adding a bookmark, so it needs
   a bound of its own: 512 entries is a few tens of kilobytes, about a fifth of the document at
   worst, and the oldest stamp falls first. An entry is a fixed digest and a stamp, so a count
   bounds the bytes; the room left in the document is checked as well. Without a bound, a page
   that walked a large history would fill the vault with retry stamps and make the seal the thing
   that refuses a save. */
export const MAX_ICON_TRIES = 512;
const TOMBSTONE_MS = TOMBSTONE_DAYS * 24 * 60 * 60 * 1000;
const SORTS = new Set(['clicks', 'recent', 'name', 'lastClicked', 'manual']);
const PATCHABLE = new Set(['name', 'url', 'pinned', 'hideLabel', 'icon', 'color', 'category']);

function fail(code, message) {
  const error = new Error(`bookmarks: ${message}`);
  error.code = code;
  return error;
}

function iso(now) {
  return new Date(typeof now === 'function' ? now() : now).toISOString();
}

function later(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  return left >= right ? left : right;
}

function earlier(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  return left <= right ? left : right;
}

/**
 * A URL as the app stores it, or a refusal.
 *
 * Only http and https are accepted. A `javascript:` bookmark is a script the page would run,
 * and a `data:` one is a document that would replace the vault; neither is a bookmark.
 *
 * @returns {{url: string, hostname: string, origin: string}}
 */
export function normalizeUrl(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw fail('INVALID_URL', 'a bookmark needs a URL');
  }
  const trimmed = input.trim();
  if (trimmed.length > MAX_URL_LENGTH) {
    throw fail('INVALID_URL', `a URL is at most ${MAX_URL_LENGTH} characters`);
  }

  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):(.*)$/i);
  let candidate = trimmed;
  if (scheme) {
    const [, name, rest] = scheme;
    /* "localhost:8080" and "example.com:8080/x" are host:port, not a scheme with no slashes. */
    const isHostPort = /^\d+(?:\/|$|\?|#)/.test(rest);
    if (!isHostPort) {
      if (!['http', 'https'].includes(name.toLowerCase())) {
        throw fail('INVALID_URL', `"${name}:" is not a bookmark scheme`);
      }
      if (!/^https?:\/\//i.test(trimmed)) candidate = `${name}://${rest}`;
    }
  }

  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
  } catch {
    throw fail('INVALID_URL', 'that is not a URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw fail('INVALID_URL', 'that is not a bookmark scheme');
  }
  /* A trailing dot is the fully qualified spelling of the same name: `example.com.` and `example.com` are one site.
     Keeping both was the one hostname spelling that produced a silent second bookmark. */
  const bare = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname;
  if (bare !== parsed.hostname) parsed.hostname = bare;

  if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
    throw fail('INVALID_URL', 'that URL has no host');
  }

  return { url: parsed.href, hostname: parsed.hostname, origin: parsed.origin };
}

/**
 * A category as the app stores it: a short label with its edges trimmed and its interior runs of
 * whitespace folded to one space. Anything that is not a string — null and undefined included — is
 * no category at all. Length is left to the caller, so add and edit refuse it the same way.
 */
export function normaliseCategory(value) {
  if (typeof value !== 'string') return '';
  return String(value).trim().replace(/\s+/g, ' ');
}

/** The key a category groups under: its lowercased, normalised form; empty means uncategorised. */
export function categoryKey(value) {
  return normaliseCategory(value).toLocaleLowerCase();
}

/** Code-point order, for where locale comparison has already said two strings are equal. */
function compareCodePoints(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Order the spellings of one category by use, then the locale's base order, then exact code points. */
function compareCategoryVariants(left, right) {
  return right[1] - left[1] ||
    left[0].localeCompare(right[0], undefined, { sensitivity: 'base' }) ||
    compareCodePoints(left[0], right[0]);
}

/**
 * The distinct categories a set of bookmarks names, each with a display label, a grouping key and a
 * count. Uncategorised bookmarks are left out. The label is the spelling used most often for that
 * key; a tie goes to the spelling that sorts first, so the same vault always shows the same label.
 * The records it reads are never changed.
 */
export function listCategories(bookmarks) {
  const groups = new Map();
  for (const bookmark of Array.isArray(bookmarks) ? bookmarks : []) {
    const key = categoryKey(bookmark?.category);
    if (key === '') continue;
    const variant = normaliseCategory(bookmark?.category);
    let group = groups.get(key);
    if (!group) {
      group = { key, variants: new Map() };
      groups.set(key, group);
    }
    group.variants.set(variant, (group.variants.get(variant) ?? 0) + 1);
  }

  return [...groups.values()]
    .map(({ key, variants }) => {
      const entries = [...variants.entries()];
      let count = 0;
      for (const [, used] of entries) count += used;
      return { key, label: entries.sort(compareCategoryVariants)[0][0], count };
    })
    .sort(
      (left, right) =>
        left.label.localeCompare(right.label, undefined, { sensitivity: 'base' }) ||
        compareCodePoints(left.key, right.key)
    );
}

/**
 * The one category a set of raw values agrees on: the normalised category held by most, counted by
 * grouping key. A tie goes to the alphabetically smallest key (`''` sorts first, so an uncategorised
 * tie stays uncategorised). The returned spelling is the most-used normalised spelling for that key;
 * a tie in spelling keeps the one that sorts first, so the same input always yields the same label.
 */
export function majorityCategory(values) {
  const list = Array.isArray(values) ? values : [];
  if (list.length === 0) return '';

  const groups = new Map();
  for (const value of list) {
    const key = categoryKey(value);
    const variant = normaliseCategory(value);
    let group = groups.get(key);
    if (!group) {
      group = { key, count: 0, variants: new Map() };
      groups.set(key, group);
    }
    group.count += 1;
    group.variants.set(variant, (group.variants.get(variant) ?? 0) + 1);
  }

  let winner = null;
  for (const group of groups.values()) {
    if (
      !winner ||
      group.count > winner.count ||
      (group.count === winner.count && group.key.localeCompare(winner.key) < 0)
    ) {
      winner = group;
    }
  }

  if (!winner || winner.key === '') return '';
  return [...winner.variants.entries()].sort(compareCategoryVariants)[0][0];
}

/**
 * The majority category for each registrable site present in `bookmarks`, keyed by site. Bookmarks
 * with no parseable hostname (and so no site) are ignored — a category can only belong to a domain.
 */
export function siteCategoryMap(bookmarks) {
  const bySite = new Map();
  for (const bookmark of Array.isArray(bookmarks) ? bookmarks : []) {
    const site = siteOf(bookmark?.hostname);
    if (site === '') continue;
    let list = bySite.get(site);
    if (!list) {
      list = [];
      bySite.set(site, list);
    }
    list.push(bookmark?.category);
  }

  const out = new Map();
  for (const [site, values] of bySite.entries()) out.set(site, majorityCategory(values));
  return out;
}

/**
 * Bring every bookmark into its site's category: one domain, one category.
 *
 * On upgrade a site may hold bookmarks in several categories; the domain takes the majority (ties
 * break to the alphabetically smallest key) and every bookmark of that site is rewritten to it.
 * If every bookmark already carries its site's majority byte-identically the document is returned
 * as-is, so a clean vault is never rewritten. A bookmark with no site is left alone.
 */
export function withSiteCategoriesApplied(document, now = Date.now) {
  assertDocument(document, 'the document');
  const categories = siteCategoryMap(document.bookmarks);

  let changed = false;
  const bookmarks = document.bookmarks.map((bookmark) => {
    const site = siteOf(bookmark?.hostname);
    if (site === '') return bookmark;
    const majority = categories.get(site) ?? '';
    if (bookmark.category === majority) return bookmark;
    changed = true;
    const next = { ...bookmark, category: majority };
    if ('updatedAt' in bookmark) next.updatedAt = iso(now);
    return next;
  });

  if (!changed) return { document, changed: false };
  return { document: { ...document, bookmarks }, changed: true };
}

/**
 * Set one category on every bookmark of a registrable site.
 *
 * The category is normalised and length-checked like any other edit, so a too-long label is refused
 * the same way. Only bookmarks whose site matches change; if none do the document is returned as-is.
 */
export function setSiteCategory(document, site, category, now = Date.now) {
  assertDocument(document, 'the document');
  const nextCategory = normaliseCategory(category);
  if (nextCategory.length > MAX_CATEGORY_LENGTH) {
    throw fail('INVALID_CATEGORY', `a category is at most ${MAX_CATEGORY_LENGTH} characters`);
  }

  let changed = false;
  const bookmarks = document.bookmarks.map((bookmark) => {
    if (siteOf(bookmark?.hostname) !== site) return bookmark;
    if (bookmark.category === nextCategory) return bookmark;
    changed = true;
    const next = { ...bookmark, category: nextCategory };
    if ('updatedAt' in bookmark) next.updatedAt = iso(now);
    return next;
  });

  if (!changed) return document;
  return { ...document, bookmarks };
}

function isIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function assertDocument(document, what) {
  if (!document || typeof document !== 'object') {
    throw fail('INVALID_DOCUMENT', `${what} is not a document`);
  }
  if (document.schema !== SCHEMA) {
    throw fail('INVALID_DOCUMENT', `${what} is schema ${document.schema}, not ${SCHEMA}`);
  }
  if (!Array.isArray(document.bookmarks) || !Array.isArray(document.tombstones)) {
    throw fail('INVALID_DOCUMENT', `${what} carries bookmarks and tombstones`);
  }
}

/** An empty document. Preferences live here so they are sealed with everything else. */
export function createDocument() {
  return {
    schema: SCHEMA,
    bookmarks: [],
    tombstones: [],
    prefs: { iconOnly: false }
  };
}

/* ---- the two icon maps, which are sealed with the document -------------------------------------
 *
 * Neither is required: a document written before they existed has neither, and a remote copy that
 * carries neither must leave the local one as it is. `iconTries` is `{ "<digest>": <ms epoch> }`
 * — when each host was last asked for an icon — and `collectedIcons` is `{ "<host>": "<data
 * URI>" }`, the picture a collected row shows. Both live here rather than on the device because a
 * copy of the browser profile must hold ciphertext, and because a name in the clear side by side
 * with a browser's history is exactly the record this app exists to avoid.
 */

function isMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The attempt index from a document that may not have one. */
export function iconTriesOf(document) {
  return isMap(document?.iconTries) ? document.iconTries : {};
}

/** The collected pictures from a document that may not have one. */
export function collectedIconsOf(document) {
  return isMap(document?.collectedIcons) ? document.collectedIcons : {};
}

/**
 * One collected row's picture, or null.
 *
 * Null is the state before the vault is open as well as the state of a host with no picture:
 * with no document in hand there is nothing to look in, and the row draws its letter. Nothing
 * waits on this — the lettered tile is what a locked page shows.
 */
export function collectedIconFor(document, host) {
  if (!isMap(document?.collectedIcons)) return null;
  const icon = document.collectedIcons[String(host ?? '')];
  return typeof icon === 'string' && icon !== '' ? icon : null;
}

/**
 * The document with one host's picture set.
 *
 * A host that is not in the map is added last, which is what lets a trim drop the oldest first.
 * A host already in the map keeps its place: the same picture again is the same document, and a
 * different one replaces the picture in place, so the order a trim reads as age does not move.
 */
export function withCollectedIcon(document, host, icon) {
  if (typeof host !== 'string' || host === '') return document;
  if (typeof icon !== 'string' || icon === '') return document;
  const collectedIcons = collectedIconsOf(document);
  if (collectedIcons[host] === icon) return document;
  return { ...document, collectedIcons: { ...collectedIcons, [host]: icon } };
}

/**
 * Keep the collected pictures inside their own budget: a count, a byte size, and the room left in
 * the document, oldest first.
 *
 * The pictures are the part of the document that can grow without anyone deciding to add a
 * bookmark, so they are bounded before the seal rather than left to make the seal fail. Entries
 * that are not a non-empty string are dropped as well, so a document from another build cannot
 * hand the renderer something that is not a picture.
 *
 * The count and the byte size are the map's own caps; `maxDocumentBytes` is the free copy's size,
 * which a library already near the cap can exhaust on its own. A vault that filled up on pictures
 * loses the oldest of them, so the seal is never refused for something the log cannot give back.
 *
 * @returns the same document when nothing needed dropping
 */
export function fitCollectedIcons(
  document,
  {
    maxEntries = MAX_COLLECTED_ICONS,
    maxBytes = MAX_COLLECTED_ICON_BYTES,
    maxDocumentBytes = FREE_DOCUMENT_BYTES
  } = {}
) {
  const collectedIcons = collectedIconsOf(document);
  const hosts = Object.keys(collectedIcons);
  const usable = hosts.filter((host) => typeof collectedIcons[host] === 'string' && collectedIcons[host] !== '');

  let bytes = 0;
  for (const host of usable) bytes += entryBytes(host, collectedIcons[host]);

  let first = 0;
  while (first < usable.length && (usable.length - first > maxEntries || bytes > maxBytes)) {
    bytes -= entryBytes(usable[first], collectedIcons[usable[first]]);
    first += 1;
  }

  const withPictures = (from) => {
    const kept = {};
    for (const host of usable.slice(from)) kept[host] = collectedIcons[host];
    return { ...document, collectedIcons: kept };
  };

  let fitted = withPictures(first);
  while (first < usable.length && documentBytes(fitted) > maxDocumentBytes) {
    first += 1;
    fitted = withPictures(first);
  }

  if (first === 0 && usable.length === hosts.length) return document;
  return fitted;
}

function documentBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** One map entry as the JSON will carry it, quotes, colon and comma included. */
function entryBytes(key, value) {
  return documentBytes({ [key]: value });
}

/**
 * Keep the attempt index inside its own budget: a count, and the room left in the document,
 * oldest stamp first.
 *
 * The index is a digest and a millisecond stamp per host, so every entry has the same shape and a
 * count bounds the bytes. It grows on its own while a sweep walks a library and the rows it
 * collected, so it is bounded before the seal rather than left to make the seal fail. Entries
 * whose value is not a finite stamp are dropped, so a document from another build cannot hand the
 * renderer a key it cannot read.
 *
 * The count is the map's own cap; `maxDocumentBytes` is the free copy's size, which a library
 * already near the cap can exhaust on its own. A vault that filled up on attempts loses the
 * oldest of them, so the seal is never refused for something that is only a retry courtesy.
 *
 * @returns the same document when nothing needed dropping
 */
export function fitIconTries(
  document,
  { maxEntries = MAX_ICON_TRIES, maxDocumentBytes = FREE_DOCUMENT_BYTES } = {}
) {
  const iconTries = iconTriesOf(document);
  const keys = Object.keys(iconTries);
  const usable = keys.filter((key) => Number.isFinite(Number(iconTries[key])));
  /* The stamp is the age, not the insertion order: a merge unions two maps, so the order the keys
     arrived in says nothing about which host was asked first. */
  const byAge = [...usable].sort(
    (left, right) => Number(iconTries[left]) - Number(iconTries[right]) || left.localeCompare(right)
  );

  let first = 0;
  while (byAge.length - first > maxEntries) first += 1;

  const withAttempts = (from) => {
    const kept = {};
    for (const key of byAge.slice(from)) kept[key] = Number(iconTries[key]);
    return { ...document, iconTries: kept };
  };

  let fitted = withAttempts(first);
  while (first < byAge.length && documentBytes(fitted) > maxDocumentBytes) {
    first += 1;
    fitted = withAttempts(first);
  }

  if (first === 0 && usable.length === keys.length) return document;
  return fitted;
}

/**
 * Both attempt maps, unioned.
 *
 * A merge may not delete what one device knows and the other does not: the newer timestamp wins
 * per digest, and a digest only one side carries is kept. A side with no map contributes nothing,
 * which is what leaves the other side's map untouched when a remote copy carries neither key.
 */
export function mergeIconTries(local, remote) {
  const kept = { ...iconTriesOf(local) };
  for (const [key, at] of Object.entries(iconTriesOf(remote))) {
    const stamp = Number(at);
    if (!Number.isFinite(stamp)) continue;
    const seen = Number(kept[key]);
    if (!Number.isFinite(seen) || stamp > seen) kept[key] = stamp;
  }
  return kept;
}

/**
 * Both collected-picture maps, unioned.
 *
 * A host the local side already has keeps the picture it has, whatever the remote side carries:
 * the two are the same site's icon, and holding the local copy keeps the insertion order a trim
 * reads as age. A host only the remote side has is added after the ones already here, for the
 * same reason.
 */
export function mergeCollectedIcons(local, remote) {
  const kept = { ...collectedIconsOf(local) };
  for (const [host, icon] of Object.entries(collectedIconsOf(remote))) {
    if (typeof icon !== 'string' || icon === '') continue;
    if (!(host in kept)) kept[host] = icon;
  }
  return kept;
}

function findIndex(document, id) {
  const at = document.bookmarks.findIndex((bookmark) => bookmark.id === id);
  if (at === -1) throw fail('NOT_FOUND', `no bookmark with id ${id}`);
  return at;
}

function findByUrl(document, url) {
  return document.bookmarks.find((bookmark) => bookmark.url === url) ?? null;
}

function nextId() {
  return crypto.randomUUID();
}

/**
 * Add one bookmark.
 *
 * @returns {{document: object, bookmark: object}} the new document and the record added
 */
export function addBookmark(document, input, now = Date.now) {
  assertDocument(document, 'the document');

  const { url, hostname, origin } = normalizeUrl(input?.url);
  const existing = findByUrl(document, url);
  if (existing) {
    const error = fail('DUPLICATE', 'that URL is already bookmarked');
    error.existingId = existing.id;
    throw error;
  }

  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (name.length > MAX_NAME_LENGTH) {
    throw fail('INVALID_NAME', `a name is at most ${MAX_NAME_LENGTH} characters`);
  }

  const category = normaliseCategory(input?.category);
  if (category.length > MAX_CATEGORY_LENGTH) {
    throw fail('INVALID_CATEGORY', `a category is at most ${MAX_CATEGORY_LENGTH} characters`);
  }

  const at = iso(now);
  const bookmark = {
    id: nextId(),
    url,
    hostname,
    origin,
    name,
    category,
    /* A hidden search term from an imported library (the retired app's `actual_name`). It is
       never rendered: a pill that used to be icon-only stays icon-only, but searching for the
       site's real title still finds it. */
    search: typeof input?.search === 'string' ? input.search.trim() : '',
    pinned: Boolean(input?.pinned),
    hideLabel: Boolean(input?.hideLabel),
    icon: input?.icon ?? null,
    color: input?.color ?? null,
    createdAt: at,
    updatedAt: at
  };

  return {
    document: { ...document, bookmarks: [...document.bookmarks, bookmark] },
    bookmark
  };
}

/**
 * Keep the document inside the size the sealed copy allows: the two icon maps are trimmed to their own budgets,
 * oldest first, so a vault that filled up on pictures loses pictures rather than bookmarks.
 */
export function fitDocument(document, { maxBytes = FREE_DOCUMENT_BYTES } = {}) {
  const attempts = fitIconTries(document, { maxDocumentBytes: maxBytes });
  return fitCollectedIcons(attempts, { maxDocumentBytes: maxBytes });
}

export function updateBookmark(document, id, patch, now = Date.now) {
  assertDocument(document, 'the document');
  const at = findIndex(document, id);
  const current = document.bookmarks[at];

  const changes = {};
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!PATCHABLE.has(key)) continue;

    if (key === 'url') {
      const { url, hostname, origin } = normalizeUrl(value);
      const clash = findByUrl(document, url);
      if (clash && clash.id !== id) {
        const error = fail('DUPLICATE', 'that URL is already bookmarked');
        error.existingId = clash.id;
        throw error;
      }
      Object.assign(changes, { url, hostname, origin });
      continue;
    }

    if (key === 'name') {
      const name = typeof value === 'string' ? value.trim() : '';
      if (name.length > MAX_NAME_LENGTH) {
        throw fail('INVALID_NAME', `a name is at most ${MAX_NAME_LENGTH} characters`);
      }
      changes.name = name;
      continue;
    }

    if (key === 'category') {
      const category = normaliseCategory(value);
      if (category.length > MAX_CATEGORY_LENGTH) {
        throw fail('INVALID_CATEGORY', `a category is at most ${MAX_CATEGORY_LENGTH} characters`);
      }
      changes.category = category;
      continue;
    }

    if (key === 'pinned' || key === 'hideLabel') {
      changes[key] = Boolean(value);
      continue;
    }

    if (key === 'icon') {
      if (value !== null && typeof value !== 'string') {
        throw fail('INVALID_ICON', 'an icon is a data URI or null');
      }
      changes.icon = value;
      continue;
    }

    if (key === 'color') {
      if (value !== null && !/^#[0-9a-f]{6}$/i.test(value)) {
        throw fail('INVALID_COLOR', 'a colour is #rrggbb or null');
      }
      changes.color = value;
    }
  }

  if (Object.keys(changes).length === 0) return document;

  const updated = { ...current, ...changes, updatedAt: iso(now) };
  const bookmarks = [...document.bookmarks];
  bookmarks[at] = updated;
  return { ...document, bookmarks };
}

/**
 * Put a device-local picture on one bookmark without making it a vault edit.
 *
 * Icons are stripped before the seal, so bumping `updatedAt` here would make an icon fetch look
 * like a bookmark change on the next sync. This changes only the picture.
 */
export function setBookmarkIcon(document, id, icon) {
  assertDocument(document, 'the document');
  if (icon !== null && typeof icon !== 'string') {
    throw fail('INVALID_ICON', 'an icon is a data URI or null');
  }
  const at = findIndex(document, id);
  const current = document.bookmarks[at];
  if (current.icon === icon) return document;
  const bookmarks = [...document.bookmarks];
  bookmarks[at] = { ...current, icon };
  return { ...document, bookmarks };
}

/** Remove one bookmark and leave a tombstone, so the removal reaches the other device. */
export function deleteBookmark(document, id, now = Date.now) {
  assertDocument(document, 'the document');
  const at = findIndex(document, id);
  const current = document.bookmarks[at];

  /* The tombstone has to outrank the record it removes. A stamp ahead of this device's clock — from
     a file, or a device whose clock runs fast — would otherwise win the merge that follows its own
     deletion, and the record would come back each time it synced. */
  const stamp = typeof now === 'function' ? now() : now;
  const edited = Date.parse(current.updatedAt);
  const deletedAt = new Date(Number.isNaN(edited) || edited <= stamp ? stamp : edited).toISOString();
  const tombstones = [
    ...document.tombstones.filter((tombstone) => tombstone.id !== id),
    { id, deletedAt }
  ];

  return {
    ...document,
    bookmarks: document.bookmarks.filter((bookmark) => bookmark.id !== id),
    tombstones
  };
}

export function togglePin(document, id, now = Date.now) {
  assertDocument(document, 'the document');
  const at = findIndex(document, id);
  const bookmarks = [...document.bookmarks];
  bookmarks[at] = {
    ...bookmarks[at],
    pinned: !bookmarks[at].pinned,
    updatedAt: iso(now)
  };
  return { ...document, bookmarks };
}

/** Case-insensitive substring over the name, the host and the full URL. */
export function filterBookmarks(document, query) {
  assertDocument(document, 'the document');
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (needle === '') return [...document.bookmarks];

  return document.bookmarks.filter((bookmark) =>
    `${bookmark.name}\n${bookmark.search ?? ''}\n${bookmark.category ?? ''}\n${bookmark.hostname}\n${bookmark.url}`
      .toLowerCase()
      .includes(needle)
  );
}

/**
 * Whether a query is narrowing the list.
 *
 * An empty query, and a query every bookmark matches, both leave the list as it was: opening a
 * bookmark from either of them changes nothing, so there is nothing to clear afterwards.
 */
export function searchNarrowsList(document, query) {
  assertDocument(document, 'the document');
  const needle = typeof query === 'string' ? query.trim() : '';
  if (needle === '') return false;
  return filterBookmarks(document, query).length < document.bookmarks.length;
}

/**
 * The manual order as a list of ids: every id the stored list still names, in the stored order,
 * followed by any bookmark the list has never seen, oldest first. A remembered order that keeps
 * an id the vault no longer holds is pruned, and a bookmark added since the last drag lands at
 * the bottom.
 */
export function normalizeManualOrder(bookmarks, stored = []) {
  if (!Array.isArray(bookmarks)) throw fail('INVALID_DOCUMENT', 'manual order needs the bookmarks');
  const known = new Set(bookmarks.map((bookmark) => bookmark.id));
  const seen = new Set();
  const order = [];
  const kept = Array.isArray(stored) ? stored : [];
  for (const id of kept) {
    if (typeof id === 'string' && known.has(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  const rest = bookmarks
    .filter((bookmark) => !seen.has(bookmark.id))
    .sort(compareAdded);
  for (const bookmark of rest) order.push(bookmark.id);
  return order;
}

/** The order bookmarks were added, oldest first. The id breaks a tie inside one millisecond. */
function compareAdded(left, right) {
  return String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) ||
    String(left.id).localeCompare(String(right.id));
}

/**
 * A sorted copy. Pinned bookmarks come first in every mode except `name`, where an alphabet the
 * user is reading should not jump around, and `manual`, where a dragged position is the only
 * order the person asked for.
 */
export function sortBookmarks(document, mode = 'clicks', manualOrder = []) {
  assertDocument(document, 'the document');
  if (!SORTS.has(mode)) throw fail('INVALID_SORT', `"${mode}" is not a sort mode`);

  if (mode === 'manual') {
    const stored = Array.isArray(manualOrder) ? manualOrder : [];
    const index = new Map(stored.map((id, at) => [id, at]));
    const rank = (bookmark) => (index.has(bookmark.id) ? index.get(bookmark.id) : stored.length);
    return [...document.bookmarks].sort(
      (left, right) => rank(left) - rank(right) || compareAdded(left, right)
    );
  }

  /* `clicks` and `lastClicked` are about visits, which this module does not hold: the page orders those itself from
     the visit rows, and here the two fall back to the name so the base order is still stable and deterministic. */
  const order = {
    clicks: (left, right) => compareNames(left, right),
    recent: (left, right) => right.createdAt.localeCompare(left.createdAt),
    name: (left, right) => compareNames(left, right),
    lastClicked: (left, right) => compareNames(left, right)
  }[mode];

  return [...document.bookmarks].sort((left, right) => {
    if (mode !== 'name' && left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    return order(left, right);
  });
}

function compareNames(left, right) {
  const leftName = left.name || left.hostname;
  const rightName = right.name || right.hostname;
  return leftName.localeCompare(rightName, undefined, { sensitivity: 'base' });
}

function isExpired(tombstone, now) {
  const deletedAt = Date.parse(tombstone.deletedAt);
  return Number.isNaN(deletedAt) || now() - deletedAt > TOMBSTONE_MS;
}

/**
 * Converge two documents.
 *
 * The fields of a bookmark come from whichever side edited it last; the click count and the
 * last click are merged by value, because a click is an event that either happened or did not.
 * A tombstone removes a record unless the record was edited strictly after the deletion, which
 * is how an intentional re-add survives a delete that reached the other device first.
 *
 * @returns {{document: object, statistics: {added: number, updated: number, removed: number}}}
 */
export function mergeDocuments(local, remote, now = Date.now, options = {}) {
  assertDocument(local, 'the local document');
  assertDocument(remote, 'the remote document');

  const localById = new Map(local.bookmarks.map((bookmark) => [bookmark.id, bookmark]));
  const remoteById = new Map(remote.bookmarks.map((bookmark) => [bookmark.id, bookmark]));

  const tombstones = new Map();
  for (const tombstone of [...local.tombstones, ...remote.tombstones]) {
    const seen = tombstones.get(tombstone.id);
    if (!seen || tombstone.deletedAt > seen.deletedAt) tombstones.set(tombstone.id, tombstone);
  }

  const ids = new Set([...localById.keys(), ...remoteById.keys(), ...tombstones.keys()]);
  const bookmarks = [];
  const keptTombstones = [];
  const statistics = { added: 0, updated: 0, removed: 0 };

  for (const id of ids) {
    const left = localById.get(id);
    const right = remoteById.get(id);
    const tombstone = tombstones.get(id);

    const merged = left && right ? mergeOne(left, right) : (left ?? right);

    if (!merged) {
      if (tombstone && !isExpired(tombstone, now)) keptTombstones.push(tombstone);
      continue;
    }

    const deletedAfterEdit = tombstone && tombstone.deletedAt >= merged.updatedAt;
    if (deletedAfterEdit) {
      if (left) statistics.removed += 1;
      if (!isExpired(tombstone, now)) keptTombstones.push(tombstone);
      continue;
    }

    bookmarks.push(merged);
    if (!left) statistics.added += 1;
    else if (right && merged.updatedAt !== left.updatedAt) statistics.updated += 1;
  }

  /* Neither icon map is deleted by a merge. A remote copy that carries neither leaves the local
     maps exactly as they are; one that carries either is unioned in, so the device that asked a
     host last, or the one that has the picture, still has it after converging. A key is only
     written when the union is not empty, which keeps a document that never had these fields the
     shape it was written with. */
  const document = {
    schema: SCHEMA,
    bookmarks,
    tombstones: keptTombstones,
    prefs: newerPrefs(local.prefs, remote.prefs)
  };

  const iconTries = mergeIconTries(local, remote);
  if (Object.keys(iconTries).length > 0) document.iconTries = iconTries;

  const collectedIcons = mergeCollectedIcons(local, remote);
  if (Object.keys(collectedIcons).length > 0) document.collectedIcons = collectedIcons;

  return { document: fitDocument(document), statistics };
}

function mergeOne(left, right) {
  return mergeBookmark(left, right);
}

/**
 * The whole preferences object from whichever side wrote it last.
 *
 * Preferences are changed on one settings screen and stored together, so the object moves as a
 * unit rather than field by field: a device that changed the sort also set the view it was
 * showing at the same moment, and mixing two devices' fields would produce a state neither of
 * them had.
 * `updatedAt` is the stamp the page writes on every change. A vault written before the stamp
 * existed carries none and loses to a stamped copy; with no stamp on either side the local
 * object is kept, so an older device can still open and sync.
 */
export function newerPrefs(local, remote) {
  const left = local ?? {};
  const right = remote ?? {};
  const leftAt = prefStamp(left);
  const rightAt = prefStamp(right);

  if (rightAt === null) return { ...left };
  if (leftAt === null) return { ...right };

  /* The newer copy wins on every key it carries, and the older one fills the keys it does not. Replacing the whole
     object lost settings whenever the newer copy had never carried them — a build that predates a preference, or an
     import with none — and the loss is silent: the collection settings live here, so losing them switches collection
     off without a word. */
  const newer = rightAt > leftAt ? right : left;
  const older = newer === right ? left : right;
  return { ...older, ...newer };
}

function prefStamp(prefs) {
  const stamp = prefs.updatedAt;
  return typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : null;
}

/**
 * The field rules for one bookmark seen on both sides. Exported because an import needs the
 * same rules: an import must not be able to produce a state two synced devices could not.
 */
export function mergeBookmark(left, right) {
  const newer = left.updatedAt >= right.updatedAt ? left : right;
  /* A build written before categories carried no `category` key at all. If that record is the
     newer one, plain LWW would drop the label the other side holds, so fall back to whichever side
     does carry one. An explicit empty string is a real clear and, being a carried field, wins. */
  const category = Object.prototype.hasOwnProperty.call(newer, 'category')
    ? newer.category
    : (left.category ?? right.category ?? '');
  return {
    ...newer,
    category,
    createdAt: earlier(left.createdAt, right.createdAt),
    updatedAt: later(left.updatedAt, right.updatedAt),
    /* A sealed copy carries no pictures. If the record that won has no icon, keep the one this
       device already holds; a remote null is "not carried", not "removed". An imported file that
       does carry one still wins. */
    icon: right.icon ?? left.icon ?? null
  };
}
