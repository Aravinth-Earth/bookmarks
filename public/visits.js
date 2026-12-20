/**
 * Visits — one row per navigation, and every grouping computed when it is read.
 *
 * The collector appends `{ id, url, visitedMs, profileId, source, private }` and nothing else. A count, a
 * site, a host and a time bucket are answers to a question asked at render time, so changing how the
 * list is drawn never rewrites a stored row and never loses a visit.
 *
 * `visitedMs` is UTC epoch milliseconds. It is the only clock a visit carries; the local machine's
 * timezone is applied only when a bucket is labelled. Rows marked `legacy` are the pre-visit aggregate
 * rows (`url`, `visits`, `firstSeenAt`, `lastSeenAt`): they are kept once, carry no per-visit times,
 * and are never expanded into visits or mixed into a time bucket.
 *
 * Pure and browser-free, so `node --test` runs every rule here.
 */

import { addressLabel, canonicalUrl, siteOf } from './collected.js';

export const LEVELS = Object.freeze(['domains', 'hosts', 'addresses']);
export const DEFAULT_LEVEL = 'domains';
export const ORDERS = Object.freeze(['visits', 'recent', 'name']);
export const DEFAULT_ORDER = 'visits';

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** An http(s) link, or null. A bare string is not a URL just because `canonicalUrl` passed it through. */
function linkOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * One visit row, or null when the input is not a visit.
 *
 * The id is required and unique: it is what makes an append idempotent, so a retried capture or a
 * re-imported history entry writes nothing new. A URL that cannot be canonicalised, or a time that
 * is not a finite number, is refused rather than guessed.
 */
export function visitRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null;
  if (id === null) return null;
  const url = canonicalUrl(raw.url);
  if (typeof url !== 'string' || url === '' || linkOf(url) === null) return null;
  const visitedMs = raw.visitedMs;
  if (typeof visitedMs !== 'number' || !Number.isFinite(visitedMs) || visitedMs < 0) return null;

  return {
    id,
    url,
    host: hostOf(url),
    visitedMs: Math.trunc(visitedMs),
    profileId: typeof raw.profileId === 'string' ? raw.profileId : '',
    source: typeof raw.source === 'string' && raw.source.length > 0 ? raw.source : 'capture',
    private: raw.private === true
  };
}

/** A pre-visit aggregate row, kept once and marked. It never becomes a visit. */
export function legacyRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = canonicalUrl(raw.url);
  if (typeof url !== 'string' || url === '' || linkOf(url) === null) return null;
  const visits = Number.isInteger(raw.visits) && raw.visits > 0 ? raw.visits : 0;
  if (visits === 0) return null;
  return {
    url,
    host: hostOf(url),
    visits,
    firstSeenAt: typeof raw.firstSeenAt === 'string' ? raw.firstSeenAt : null,
    lastSeenAt: typeof raw.lastSeenAt === 'string' ? raw.lastSeenAt : null,
    private: raw.private === true,
    legacy: true
  };
}

/** The visits inside a range, for one profile when one is named. */
export function inRange(visits, { from = null, to = null, profileId = null } = {}) {
  const list = Array.isArray(visits) ? visits : [];
  return list.filter((visit) => {
    if (!visit || visit.legacy === true) return false;
    if (profileId !== null && visit.profileId !== profileId) return false;
    if (from !== null && visit.visitedMs < from) return false;
    if (to !== null && visit.visitedMs > to) return false;
    return true;
  });
}

function unitKey(visit, level) {
  if (level === 'addresses') return visit.url;
  if (level === 'hosts') return visit.host || hostOf(visit.url);
  return siteOf(visit.host || hostOf(visit.url));
}

function unitLabel(key, level) {
  if (level === 'addresses') return addressLabel(key);
  return key;
}

function compareUnits(order) {
  return (left, right) => {
    if (order === 'name') return String(left.label).localeCompare(String(right.label));
    if (order === 'recent') {
      if (right.lastVisitedMs !== left.lastVisitedMs) return right.lastVisitedMs - left.lastVisitedMs;
      return String(left.label).localeCompare(String(right.label));
    }
    if (right.visits !== left.visits) return right.visits - left.visits;
    return String(left.label).localeCompare(String(right.label));
  };
}

/**
 * Group visits at one level. A count is the number of rows that landed in the unit, nothing else.
 * `parent` is the site of a host and the host of an address, so a caller can nest without re-deriving.
 */
export function foldVisits(visits, { level = DEFAULT_LEVEL, order = DEFAULT_ORDER, from = null, to = null, profileId = null } = {}) {
  const safeLevel = LEVELS.includes(level) ? level : DEFAULT_LEVEL;
  const safeOrder = ORDERS.includes(order) ? order : DEFAULT_ORDER;
  const units = new Map();

  for (const visit of inRange(visits, { from, to, profileId })) {
    const key = unitKey(visit, safeLevel);
    const seen = units.get(key);
    if (seen === undefined) {
      const host = visit.host || hostOf(visit.url);
      units.set(key, {
        kind: safeLevel === 'domains' ? 'site' : safeLevel === 'hosts' ? 'host' : 'address',
        key,
        label: unitLabel(key, safeLevel),
        parent: safeLevel === 'hosts' ? siteOf(host) : safeLevel === 'addresses' ? host : null,
        visits: 1,
        firstVisitedMs: visit.visitedMs,
        lastVisitedMs: visit.visitedMs
      });
      continue;
    }
    seen.visits += 1;
    if (visit.visitedMs < seen.firstVisitedMs) seen.firstVisitedMs = visit.visitedMs;
    if (visit.visitedMs > seen.lastVisitedMs) seen.lastVisitedMs = visit.visitedMs;
  }

  return [...units.values()].sort(compareUnits(safeOrder));
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/**
 * Visits counted per hour or per local calendar day, oldest first.
 *
 * The bucket label is local time because a person reads their own day; the stored moment stays UTC.
 */
export function timeBuckets(visits, { by = 'day', from = null, to = null, profileId = null } = {}) {
  const buckets = new Map();
  for (const visit of inRange(visits, { from, to, profileId })) {
    const when = new Date(visit.visitedMs);
    const key =
      by === 'hour'
        ? `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}`
        : `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
    const seen = buckets.get(key);
    if (seen === undefined) buckets.set(key, { key, visits: 1, firstMs: visit.visitedMs, lastMs: visit.visitedMs });
    else {
      seen.visits += 1;
      if (visit.visitedMs < seen.firstMs) seen.firstMs = visit.visitedMs;
      if (visit.visitedMs > seen.lastMs) seen.lastMs = visit.visitedMs;
    }
  }
  return [...buckets.values()].sort((left, right) => left.key.localeCompare(right.key));
}

/** The totals a summary line can show, computed from the same rows. */
export function summariseVisits(visits) {
  const list = inRange(visits);
  if (list.length === 0) return { total: 0, addresses: 0, hosts: 0, sites: 0, profiles: 0, firstMs: null, lastMs: null };
  const addresses = new Set();
  const hosts = new Set();
  const sites = new Set();
  const profiles = new Set();
  let firstMs = list[0].visitedMs;
  let lastMs = list[0].visitedMs;
  for (const visit of list) {
    addresses.add(visit.url);
    const host = visit.host || hostOf(visit.url);
    hosts.add(host);
    sites.add(siteOf(host));
    if (visit.profileId) profiles.add(visit.profileId);
    if (visit.visitedMs < firstMs) firstMs = visit.visitedMs;
    if (visit.visitedMs > lastMs) lastMs = visit.visitedMs;
  }
  return {
    total: list.length,
    addresses: addresses.size,
    hosts: hosts.size,
    sites: sites.size,
    profiles: profiles.size,
    firstMs,
    lastMs
  };
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function searchMatch(visit, needle) {
  if (needle === '') return true;
  return `${visit.url} ${visit.host}`.toLowerCase().includes(needle);
}

/**
 * The rows the collected section draws.
 *
 * `mode` is the rollup the person chose: `grouped` nests site → host → page, and the three flat modes show one
 * level each. `held` is the vault's own addresses, dropped here so an address never appears in both sections.
 * The visit floor is a view filter: rows under it are hidden, not deleted.
 */
export function displayRows(
  visits,
  { mode = 'grouped', order = 'visits', held = [], minVisits = 1, from = null, to = null, profileId = null, query = '' } = {}
) {
  const heldSet = new Set((Array.isArray(held) ? held : []).map((url) => canonicalUrl(url)));
  const needle = String(query ?? '').trim().toLowerCase();
  const safeOrder = ORDERS.includes(order) ? order : DEFAULT_ORDER;

  const usable = inRange(visits, { from, to, profileId }).filter(
    (visit) => !heldSet.has(visit.url) && searchMatch(visit, needle)
  );
  if (usable.length === 0) return [];

  /* The visit floor is per address: a site keeps every visit of the addresses that passed the floor. */
  const perAddress = new Map();
  for (const visit of usable) perAddress.set(visit.url, (perAddress.get(visit.url) ?? 0) + 1);
  const kept = usable.filter((visit) => perAddress.get(visit.url) >= Math.max(1, Number(minVisits) || 1));
  if (kept.length === 0) return [];

  function unitOf(key, kind, parent, rows) {
    let visitsCount = 0;
    let firstMs = null;
    let lastMs = null;
    let url = null;
    for (const visit of rows) {
      visitsCount += 1;
      if (firstMs === null || visit.visitedMs < firstMs) firstMs = visit.visitedMs;
      if (lastMs === null || visit.visitedMs > lastMs) lastMs = visit.visitedMs;
      if (kind === 'address') url = visit.url;
    }
    if (url === null) url = kind === 'host' ? `https://${key}/` : `https://${key}/`;
    return {
      key,
      kind,
      label: kind === 'address' ? addressLabel(key) : key,
      url,
      host: kind === 'address' ? hostOf(key) : key,
      parent,
      visits: visitsCount,
      firstVisitedMs: firstMs,
      lastVisitedMs: lastMs,
      lastSeenAt: iso(lastMs),
      depth: 0,
      isParent: false,
      addable: true
    };
  }

  function group(rows, level) {
    const map = new Map();
    for (const visit of rows) {
      const key = unitKey(visit, level);
      const bucket = map.get(key);
      if (bucket === undefined) map.set(key, [visit]);
      else bucket.push(visit);
    }
    return map;
  }

  function flat(rows, level) {
    const groups = group(rows, level);
    const out = [];
    for (const [key, list] of groups) {
      const host = list[0].host || hostOf(list[0].url);
      const parent = level === 'hosts' ? siteOf(host) : level === 'addresses' ? host : null;
      const kind = level === 'domains' ? 'site' : level === 'hosts' ? 'host' : 'address';
      out.push(unitOf(key, kind, parent, list));
    }
    return out.sort(compareUnits(safeOrder));
  }

  if (mode === 'addresses') return flat(kept, 'addresses');
  if (mode === 'hosts') return flat(kept, 'hosts');
  if (mode === 'domains') return flat(kept, 'domains');

  /* Grouped: a site holds its hosts, a host holds its pages. */
  const sites = group(kept, 'domains');
  const rows = [];
  const siteRows = [...sites.entries()]
    .map(([siteKey, siteVisits]) => ({ site: unitOf(siteKey, 'site', null, siteVisits), siteVisits }))
    .sort((left, right) => compareUnits(safeOrder)(left.site, right.site));
  for (const { site, siteVisits } of siteRows) {
    site.isParent = true;
    site.depth = 0;
    rows.push(site);
    const hostRows = [...group(siteVisits, 'hosts').entries()]
      .map(([hostKey, hostVisits]) => ({ host: unitOf(hostKey, 'host', site.key, hostVisits), hostVisits }))
      .sort((left, right) => compareUnits(safeOrder)(left.host, right.host));
    for (const { host, hostVisits } of hostRows) {
      host.depth = 1;
      const pages = flat(hostVisits, 'addresses').map((page) => ({ ...page, depth: 2 }));
      /* A host with one page at its own root is the host row itself; drawing it twice is noise. */
      const children = pages.length === 1 && pages[0].key === `https://${host.key}/` ? [] : pages;
      host.isParent = children.length > 0;
      rows.push(host);
      for (const page of children) rows.push(page);
    }
  }
  return rows;
}

/**
 * Fold the pre-visit aggregate rows for the one legacy block.
 *
 * They are counts, not visits: no per-visit time exists for them, so they are returned as one total
 * with the first and last sighting that was stored, never split into fabricated visits.
 */
export function legacyTotal(items) {
  const rows = (Array.isArray(items) ? items : []).map(legacyRecord).filter(Boolean);
  let visits = 0;
  let firstMs = null;
  let lastMs = null;
  for (const row of rows) {
    visits += row.visits;
    const first = row.firstSeenAt ? Date.parse(row.firstSeenAt) : NaN;
    const last = row.lastSeenAt ? Date.parse(row.lastSeenAt) : NaN;
    if (Number.isFinite(first) && (firstMs === null || first < firstMs)) firstMs = first;
    if (Number.isFinite(last) && (lastMs === null || last > lastMs)) lastMs = last;
  }
  return { visits, addresses: rows.length, firstMs, lastMs, legacy: true };
}

/** The ranges the insights view offers, and the UTC start of each. `all` has no floor. */
export const RANGES = Object.freeze(['7', '30', '90', '365', 'all']);
const RANGE_DAYS = Object.freeze({ 7: 7, 30: 30, 90: 90, 365: 365 });

export function rangeStart(range, now = Date.now()) {
  const days = RANGE_DAYS[String(range)];
  return Number.isInteger(days) ? now - days * 86_400_000 : null;
}

const WEEKDAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

/**
 * Visits counted by local hour of day (0–23) or by local weekday (0 = Sunday).
 * Empty slots are present with a zero so a chart has a fixed axis.
 */
export function histogram(visits, { by = 'hour', from = null, to = null, profileId = null } = {}) {
  const size = by === 'weekday' ? 7 : 24;
  const counts = new Array(size).fill(0);
  for (const visit of inRange(visits, { from, to, profileId })) {
    const when = new Date(visit.visitedMs);
    const index = by === 'weekday' ? when.getDay() : when.getHours();
    counts[index] += 1;
  }
  if (by === 'weekday') {
    return counts.map((count, index) => ({ key: WEEKDAYS[index], index, visits: count }));
  }
  return counts.map((count, index) => ({ key: `${String(index).padStart(2, '0')}:00`, index, visits: count }));
}

export const DAY_PARTS = Object.freeze([
  { key: 'night', label: 'Night (0–6)', from: 0, to: 6 },
  { key: 'morning', label: 'Morning (6–12)', from: 6, to: 12 },
  { key: 'afternoon', label: 'Afternoon (12–18)', from: 12, to: 18 },
  { key: 'evening', label: 'Evening (18–24)', from: 18, to: 24 }
]);

/**
 * Which sites are used at which part of the day: the top `limit` sites by visits, each split into the four
 * day parts. Answers "what time do I use which site" without storing anything new.
 */
export function siteTimeMatrix(visits, { from = null, to = null, profileId = null, limit = 5 } = {}) {
  const list = inRange(visits, { from, to, profileId });
  const top = foldVisits(list, { level: 'domains', order: 'visits' }).slice(0, limit);
  const topKeys = new Set(top.map((row) => row.key));
  const matrix = new Map(top.map((row) => [row.key, { site: row.key, total: row.visits, parts: Object.fromEntries(DAY_PARTS.map((part) => [part.key, 0])) }]));

  for (const visit of list) {
    const site = siteOf(visit.host || hostOf(visit.url));
    if (!topKeys.has(site)) continue;
    const hour = new Date(visit.visitedMs).getHours();
    const part = DAY_PARTS.find((entry) => hour >= entry.from && hour < entry.to);
    if (part) matrix.get(site).parts[part.key] += 1;
  }

  return top.map((row) => matrix.get(row.key));
}
