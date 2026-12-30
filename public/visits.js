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
/* The three fold levels the collected list offers. */
export const FOLD_MODES = Object.freeze(['domains', 'hosts', 'pages']);
export const DEFAULT_FOLD_MODE = 'pages';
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
    source: typeof raw.source === 'string' && raw.source !== '' ? raw.source : 'legacy',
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
  const host = visit.host || hostOf(visit.url);
  return `${visit.url} ${host}`.toLowerCase().includes(needle);
}

/** Read a stored rollup preference: `grouped` and `addresses` were the older names of `pages`. */
function foldModeOf(mode) {
  if (mode === 'domains' || mode === 'hosts' || mode === 'pages') return mode;
  if (mode === 'grouped' || mode === 'addresses') return 'pages';
  return DEFAULT_FOLD_MODE;
}

/**
 * The rows the collected section draws.
 *
 * Three fold levels, every count computed when it is read:
 * `domains` shows one row per site, `hosts` nests each site's hosts under it, and `pages` nests the pages under each
 * host. `held` is the vault's own addresses, dropped here so an address never appears in both sections.
 */
export function displayRows(
  visits,
  { mode = DEFAULT_FOLD_MODE, order = 'visits', held = [], from = null, to = null, profileId = null, query = '' } = {}
) {
  const heldSet = new Set((Array.isArray(held) ? held : []).map((url) => canonicalUrl(url)));
  const needle = String(query ?? '').trim().toLowerCase();
  const safeOrder = ORDERS.includes(order) ? order : DEFAULT_ORDER;
  const foldMode = foldModeOf(mode);

  const usable = inRange(visits, { from, to, profileId }).filter(
    (visit) => !heldSet.has(visit.url) && searchMatch(visit, needle)
  );
  if (usable.length === 0) return [];
  const kept = usable;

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

  if (foldMode === 'domains') return flat(kept, 'domains');

  /* Folded: a site holds its hosts, and the pages level also holds each host's pages. */
  const sites = group(kept, 'domains');
  const rows = [];
  const siteRows = [...sites.entries()]
    .map(([siteKey, siteVisits]) => ({ site: unitOf(siteKey, 'site', null, siteVisits), siteVisits }))
    .sort((left, right) => compareUnits(safeOrder)(left.site, right.site));
  for (const { site, siteVisits } of siteRows) {
    const hostRows = [...group(siteVisits, 'hosts').entries()]
      .map(([hostKey, hostVisits]) => ({ host: unitOf(hostKey, 'host', site.key, hostVisits), hostVisits }))
      .sort((left, right) => compareUnits(safeOrder)(left.host, right.host));
    site.isParent = hostRows.length > 0;
    site.depth = 0;
    rows.push(site);
    for (const { host, hostVisits } of hostRows) {
      host.depth = 1;
      if (foldMode === 'hosts') {
        host.isParent = false;
        rows.push(host);
        continue;
      }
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
  const addresses = new Set();
  let visits = 0;
  let firstMs = null;
  let lastMs = null;
  for (const row of rows) {
    visits += row.visits;
    addresses.add(row.url);
    const first = row.firstSeenAt ? Date.parse(row.firstSeenAt) : NaN;
    const last = row.lastSeenAt ? Date.parse(row.lastSeenAt) : NaN;
    if (Number.isFinite(first) && (firstMs === null || first < firstMs)) firstMs = first;
    if (Number.isFinite(last) && (lastMs === null || last > lastMs)) lastMs = last;
  }
  return { visits, addresses: addresses.size, firstMs, lastMs, legacy: true };
}

/**
 * Fold stored earlier-count slots and the extension's own earlier rows into the rows the page draws and counts.
 *
 * Counts kept under one address and source keep the larger total and the wider date range. The old document's
 * counts (`uses:<device>`, `click`, `open`) and the `legacy` aggregate written before sources existed describe the
 * same history: the aggregate covers the slots, so the two are combined as the larger of the slot sum and the
 * aggregate, never added together. An extension row (`ext:<device>`) or any other source is a separate device's
 * count and adds to the total.
 */
export function combineLegacyRows(stored, extension, extensionFallbackSource = 'ext:local') {
  const slots = new Map();

  const add = (raw, fallbackSource) => {
    if (!raw || typeof raw !== 'object') return;
    const url = canonicalUrl(raw.url);
    if (typeof url !== 'string' || url === '' || linkOf(url) === null) return;
    const visits = Number.isInteger(raw.visits) && raw.visits > 0 ? raw.visits : 0;
    if (visits === 0) return;
    const source = typeof raw.source === 'string' && raw.source !== '' ? raw.source : fallbackSource;
    const key = `${url}\u0000${source}`;
    const row = {
      url,
      source,
      visits,
      firstSeenAt: typeof raw.firstSeenAt === 'string' ? raw.firstSeenAt : null,
      lastSeenAt: typeof raw.lastSeenAt === 'string' ? raw.lastSeenAt : null
    };
    const before = slots.get(key);
    if (before === undefined) {
      slots.set(key, row);
      return;
    }
    slots.set(key, {
      url,
      source,
      visits: Math.max(before.visits, row.visits),
      firstSeenAt: [before.firstSeenAt, row.firstSeenAt].filter(Boolean).sort()[0] ?? null,
      lastSeenAt: [before.lastSeenAt, row.lastSeenAt].filter(Boolean).sort().pop() ?? null
    });
  };

  for (const row of Array.isArray(stored) ? stored : []) add(row, 'legacy');
  for (const row of Array.isArray(extension) ? extension : []) add(row, extensionFallbackSource);

  const byUrl = new Map();
  for (const row of slots.values()) {
    if (!byUrl.has(row.url)) byUrl.set(row.url, []);
    byUrl.get(row.url).push(row);
  }

  const out = [];
  for (const [url, rows] of byUrl) {
    let aggregate = 0;
    let documentSlots = 0;
    let firstSeenAt = null;
    let lastSeenAt = null;
    const other = [];
    const widen = (row) => {
      if (row.firstSeenAt && (firstSeenAt === null || row.firstSeenAt < firstSeenAt)) firstSeenAt = row.firstSeenAt;
      if (row.lastSeenAt && (lastSeenAt === null || row.lastSeenAt > lastSeenAt)) lastSeenAt = row.lastSeenAt;
    };
    for (const row of rows) {
      if (row.source === 'legacy') {
        aggregate = Math.max(aggregate, row.visits);
        widen(row);
      } else if (row.source === 'click' || row.source === 'open' || row.source.startsWith('uses:')) {
        documentSlots += row.visits;
        widen(row);
      } else {
        other.push(row);
      }
    }
    const fromDocument = Math.max(aggregate, documentSlots);
    if (fromDocument > 0) {
      out.push({ url, source: 'doc', visits: fromDocument, firstSeenAt, lastSeenAt });
    }
    for (const row of other.sort((left, right) => left.source.localeCompare(right.source))) {
      out.push({ ...row });
    }
  }

  return out.sort((left, right) => left.url.localeCompare(right.url) || left.source.localeCompare(right.source));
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

/* ---------------------------------------------------------- insight signals */

export const WEEK_MS = 7 * 86_400_000;
export const SESSION_GAP_MS = 30 * 60_000;
const DAY_PARTS_LOOKUP = [
  { key: 'night', from: 0, to: 6, phrase: 'late nights' },
  { key: 'morning', from: 6, to: 12, phrase: 'mornings' },
  { key: 'afternoon', from: 12, to: 18, phrase: 'afternoons' },
  { key: 'evening', from: 18, to: 24, phrase: 'evenings' }
];

function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
function domainOf(visit) {
  return siteOf(visit.host || hostOf(visit.url));
}
function peakPhrase(visits) {
  const counts = [0, 0, 0, 0];
  for (const visit of visits) {
    const hour = new Date(visit.visitedMs).getHours();
    const index = hour < 6 ? 0 : hour < 12 ? 1 : hour < 18 ? 2 : 3;
    counts[index] += 1;
  }
  const best = counts.indexOf(Math.max(...counts));
  return DAY_PARTS_LOOKUP[best].phrase;
}

/** Continuous browsing per profile: a new session starts after a gap longer than `gapMs` (default 30 min). */
export function sessions(visits, { gapMs = SESSION_GAP_MS, from = null, to = null, profileId = null } = {}) {
  const list = inRange(visits, { from, to, profileId }).sort((left, right) => left.visitedMs - right.visitedMs);
  const out = [];
  const open = new Map();
  for (const visit of list) {
    const profile = visit.profileId || '';
    const current = open.get(profile);
    if (!current || visit.visitedMs - current.endMs > gapMs) {
      const site = domainOf(visit);
      const session = { profileId: profile, startMs: visit.visitedMs, endMs: visit.visitedMs, visits: 1, sites: new Set([site]), siteCounts: new Map([[site, 1]]) };
      out.push(session);
      open.set(profile, session);
    } else {
      const site = domainOf(visit);
      current.endMs = visit.visitedMs;
      current.visits += 1;
      current.sites.add(site);
      current.siteCounts.set(site, (current.siteCounts.get(site) ?? 0) + 1);
    }
  }
  return out;
}

/** Rolling seven-day windows ending now, oldest first: the last is "this week", the rest are history. */
export function weekSeries(visits, { now = Date.now(), weeks = 8 } = {}) {
  const series = [];
  for (let index = weeks - 1; index >= 0; index -= 1) {
    const to = now - index * WEEK_MS;
    const from = to - WEEK_MS;
    const list = inRange(visits, { from, to: to - 1 });
    series.push({ from, to, visits: list.length, addresses: new Set(list.map((visit) => visit.url)).size });
  }
  return series;
}

/** This week against the usual: the median of the four weeks before it, with the usual range. */
export function deltaSummary(visits, { now = Date.now() } = {}) {
  const series = weekSeries(visits, { now, weeks: 5 });
  const current = series[series.length - 1];
  const history = series.slice(0, -1).map((week) => week.visits);
  const usual = Math.round(median(history));
  const low = Math.min(...history);
  const high = Math.max(...history);
  const change = usual > 0 ? Math.round(((current.visits - usual) / usual) * 100) : 0;
  const weekVisits = inRange(visits, { from: current.from, to: current.to - 1 });
  const activeDays = new Set(weekVisits.map((visit) => localDay(visit.visitedMs))).size;

  let verdict = 'about usual';
  if (usual > 0 && high > 0) {
    if (current.visits > high * 1.05) verdict = 'busier than usual';
    else if (current.visits < low * 0.95) verdict = 'quieter than usual';
  } else if (current.visits > 0) verdict = 'your first week';

  return { series, current: { ...current, addresses: weekVisits.length ? new Set(weekVisits.map((v) => v.url)).size : 0 }, usual, low, high, change, activeDays, verdict };
}

/** Domains whose weekly visits moved the most against the usual per-week count. */
export function movers(visits, { now = Date.now(), limit = 3 } = {}) {
  const weekStart = now - WEEK_MS;
  const historyStart = now - 5 * WEEK_MS;
  const current = inRange(visits, { from: weekStart, to: now });
  const history = inRange(visits, { from: historyStart, to: weekStart - 1 });

  const currentBy = new Map();
  for (const visit of current) {
    const site = domainOf(visit);
    currentBy.set(site, (currentBy.get(site) ?? 0) + 1);
  }
  const historyBy = new Map();
  for (const visit of history) {
    const site = domainOf(visit);
    historyBy.set(site, (historyBy.get(site) ?? 0) + 1);
  }

  const rows = [];
  for (const site of new Set([...currentBy.keys(), ...historyBy.keys()])) {
    const cur = currentBy.get(site) ?? 0;
    const usual = (historyBy.get(site) ?? 0) / 4;
    const delta = Math.round(cur - usual);
    const noise = Math.max(4, Math.round(0.25 * Math.max(cur, usual)));
    if (Math.abs(delta) < noise) continue;
    rows.push({
      site,
      current: cur,
      usual: Math.round(usual * 10) / 10,
      delta,
      when: peakPhrase(current.filter((visit) => domainOf(visit) === site))
    });
  }
  return rows.sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta)).slice(0, limit);
}

/** One anomaly worth a sentence, only when it actually stands out. */
export function findSurprise(visits, { now = Date.now() } = {}) {
  const weekStart = now - WEEK_MS;
  const current = inRange(visits, { from: weekStart, to: now });
  if (current.length < 10) return null;
  const history = inRange(visits, { from: now - 5 * WEEK_MS, to: weekStart - 1 });

  /* A single domain taking a much larger share than it usually does. */
  const shareOf = (list) => {
    const map = new Map();
    for (const visit of list) {
      const site = domainOf(visit);
      map.set(site, (map.get(site) ?? 0) + 1);
    }
    return map;
  };
  const curShare = shareOf(current);
  const histShare = shareOf(history);
  const top = [...curShare.entries()].sort((left, right) => right[1] - left[1])[0];
  if (top) {
    const curPct = top[1] / current.length;
    const usualPct = history.length === 0 ? 0 : (histShare.get(top[0]) ?? 0) / history.length;
    if (curPct >= 0.42 && usualPct < 0.28) {
      return { kind: 'share', text: `${top[0]} is ${Math.round(curPct * 100)}% of your visits this week (usually ${Math.round(usualPct * 100)}%).` };
    }
  }

  /* A new domain that already matters. */
  const seenBefore = new Set(history.map((visit) => domainOf(visit)));
  const fresh = [...curShare.entries()].filter(([site, count]) => !seenBefore.has(site) && count >= 5 && count >= 0.12 * current.length);
  if (fresh.length > 0) {
    const [site, count] = fresh.sort((left, right) => right[1] - left[1])[0];
    return { kind: 'new', text: `${site} is new this week — ${count} visits.` };
  }

  /* A late-night cluster much larger than the usual late-night share. */
  const lateNight = (list) => list.filter((visit) => {
    const hour = new Date(visit.visitedMs).getHours();
    return hour >= 0 && hour < 4;
  });
  const nightNow = lateNight(current);
  const nightBefore = lateNight(history);
  const nightShare = nightNow.length / current.length;
  const nightUsual = history.length === 0 ? 0 : nightBefore.length / history.length;
  if (nightNow.length >= 8 && nightShare >= 0.22 && nightUsual < 0.12) {
    return { kind: 'night', text: `${nightNow.length} visits between midnight and 04:00 this week (usually ${Math.round(nightUsual * 100)}% of visits).` };
  }

  /* One session returning to the same site again and again, over a span long enough to call a session. */
  let worst = null;
  for (const session of sessions(current)) {
    const minutes = Math.round((session.endMs - session.startMs) / 60_000);
    if (minutes < 5) continue;
    for (const [site, count] of session.siteCounts) {
      if (count >= 8 && (!worst || count > worst.count)) worst = { site, count, minutes };
    }
  }
  if (worst) return { kind: 'burst', text: `${worst.count} visits to ${worst.site} inside one session of about ${worst.minutes} minutes.` };

  return null;
}

/** Routines: when your browsing day starts and stops, your busiest windows, and pages in 3 of the last 4 weeks. */
export function routines(visits, { now = Date.now() } = {}) {
  const list = inRange(visits, { from: now - 28 * 86_400_000, to: now });
  const days = [...new Set(list.map((visit) => localDay(visit.visitedMs)))].sort();
  if (days.length < 7) return { activeDays: days.length, dayEdges: null, peakWindows: [], weeklyPages: [] };

  /* First and last visit per day, summarised by the median minutes-of-day. */
  const edges = new Map();
  for (const visit of list) {
    const key = localDay(visit.visitedMs);
    const when = new Date(visit.visitedMs);
    const minutes = when.getHours() * 60 + when.getMinutes();
    const row = edges.get(key) ?? { first: minutes, last: minutes };
    if (minutes < row.first) row.first = minutes;
    if (minutes > row.last) row.last = minutes;
    edges.set(key, row);
  }
  const rows = [...edges.values()];
  const fmt = (minutes) => `${pad(Math.floor(minutes / 60))}:${pad(Math.round(minutes % 60))}`;
  const dayEdges = {
    first: fmt(median(rows.map((row) => row.first))),
    last: fmt(median(rows.map((row) => row.last)))
  };

  /* Busiest windows: contiguous hours whose visit count is well above the hourly average, top two. */
  const hourTotals = new Array(24).fill(0);
  for (const visit of list) hourTotals[new Date(visit.visitedMs).getHours()] += 1;
  const mean = list.length / 24;
  const windows = [];
  let run = null;
  for (let hour = 0; hour <= 24; hour += 1) {
    const strong = hour < 24 && hourTotals[hour] >= mean * 1.35 && hourTotals[hour] >= 8;
    if (strong && run === null) run = { start: hour, end: hour, visits: hourTotals[hour] };
    else if (strong) {
      run.end = hour;
      run.visits += hourTotals[hour];
    } else if (run !== null) {
      windows.push(run);
      run = null;
    }
  }
  const peakWindows = windows
    .sort((left, right) => right.visits - left.visits)
    .slice(0, 2)
    .map((window) => ({
      startHour: window.start,
      endHour: window.end,
      label: `${pad(window.start)}:00–${pad(window.end)}:59`,
      visits: window.visits
    }));

  const weeks = [0, 1, 2, 3].map((index) => [now - (index + 1) * WEEK_MS, now - index * WEEK_MS]);
  const seenWeeks = new Map();
  for (const visit of list) {
    const index = weeks.findIndex(([from, to]) => visit.visitedMs >= from && visit.visitedMs <= to);
    if (index === -1) continue;
    const row = seenWeeks.get(visit.url) ?? { url: visit.url, host: visit.host || hostOf(visit.url), weeks: new Set(), visits: 0, lastMs: 0 };
    row.weeks.add(index);
    row.visits += 1;
    if (visit.visitedMs > row.lastMs) row.lastMs = visit.visitedMs;
    seenWeeks.set(visit.url, row);
  }
  const weeklyPages = [...seenWeeks.values()]
    .filter((row) => row.weeks.size >= 3)
    .sort((left, right) => right.weeks.size - left.weeks.size || right.visits - left.visits)
    .slice(0, 5)
    .map((row) => ({ url: row.url, host: row.host, weeks: row.weeks.size, visits: row.visits, lastMs: row.lastMs }));

  return { activeDays: days.length, dayEdges, peakWindows, weeklyPages };
}

const SKIP_HOSTS = new Set([
  'localhost', '127.0.0.1',
  'www.google.com', 'google.com', 'www.bing.com', 'bing.com', 'duckduckgo.com', 'search.brave.com',
  'mail.google.com', 'outlook.live.com', 'mail.yahoo.com', 'mail.proton.me'
]);

function isEverydayHost(host) {
  return SKIP_HOSTS.has(host) || host.endsWith('.google.com');
}

/** Pages worth saving: opened often across several days and not yet in the vault. */
export function saveWorthy(visits, { held = [], now = Date.now(), limit = 5 } = {}) {
  const heldSet = new Set((Array.isArray(held) ? held : []).map((url) => canonicalUrl(url)));
  const map = new Map();
  for (const visit of visits) {
    if (visit.legacy === true) continue;
    const host = visit.host || hostOf(visit.url);
    if (isEverydayHost(host) || heldSet.has(visit.url)) continue;
    const row = map.get(visit.url) ?? { url: visit.url, host, visits: 0, days: new Set(), firstMs: visit.visitedMs, lastMs: visit.visitedMs };
    row.visits += 1;
    row.days.add(localDay(visit.visitedMs));
    if (visit.visitedMs < row.firstMs) row.firstMs = visit.visitedMs;
    if (visit.visitedMs > row.lastMs) row.lastMs = visit.visitedMs;
    map.set(visit.url, row);
  }
  return [...map.values()]
    .filter((row) => row.visits >= 4 && row.days.size >= 3)
    .sort((left, right) => right.visits - left.visits)
    .slice(0, limit)
    .map((row) => ({ url: row.url, host: row.host, visits: row.visits, days: row.days.size, lastMs: row.lastMs }));
}

/** Forgotten repeats, plus pages that carry today's date from a year or more ago. */
export function rediscover(visits, { held = [], now = Date.now(), limit = 4 } = {}) {
  const heldSet = new Set((Array.isArray(held) ? held : []).map((url) => canonicalUrl(url)));
  const map = new Map();
  for (const visit of visits) {
    if (visit.legacy === true) continue;
    const host = visit.host || hostOf(visit.url);
    if (isEverydayHost(host) || heldSet.has(visit.url)) continue;
    const row = map.get(visit.url) ?? { url: visit.url, host, visits: 0, days: new Set(), lastMs: visit.visitedMs };
    row.visits += 1;
    row.days.add(localDay(visit.visitedMs));
    if (visit.visitedMs > row.lastMs) row.lastMs = visit.visitedMs;
    map.set(visit.url, row);
  }
  const gems = [...map.values()]
    .filter((row) => row.visits >= 5 && row.days.size >= 3 && now - row.lastMs >= 60 * 86_400_000)
    .sort((left, right) => right.visits - left.visits)
    .slice(0, limit)
    .map((row) => ({ url: row.url, host: row.host, visits: row.visits, days: row.days.size, lastMs: row.lastMs, daysAgo: Math.round((now - row.lastMs) / 86_400_000) }));

  const today = new Date(now);
  const onThisDay = inRange(visits)
    .filter((visit) => {
      if (visit.legacy === true) return false;
      const when = new Date(visit.visitedMs);
      return now - visit.visitedMs >= 335 * 86_400_000 && when.getMonth() === today.getMonth() && when.getDate() === today.getDate();
    })
    .slice(0, 3)
    .map((visit) => ({ url: visit.url, host: visit.host || hostOf(visit.url), visitedMs: visit.visitedMs }));

  return { gems, onThisDay };
}

/** The profile dimension, compare-only: share, peak window and sites seen in one profile alone. */
export function profileSplit(visits, { now = Date.now(), from = null, to = null } = {}) {
  const list = inRange(visits, { from: from ?? now - 30 * 86_400_000, to: to ?? now });
  const total = list.length;
  const byProfile = new Map();
  const siteProfiles = new Map();
  for (const visit of list) {
    const key = visit.profileId || 'this browser';
    const row = byProfile.get(key) ?? { id: key, visits: 0, list: [] };
    row.visits += 1;
    row.list.push(visit);
    byProfile.set(key, row);
    const site = domainOf(visit);
    const set = siteProfiles.get(site) ?? new Set();
    set.add(key);
    siteProfiles.set(site, set);
  }
  const profiles = [...byProfile.values()]
    .sort((left, right) => right.visits - left.visits)
    .map((row) => ({ id: row.id, visits: row.visits, share: total === 0 ? 0 : row.visits / total, when: peakPhrase(row.list) }));
  const sitesByCount = new Map();
  for (const visit of list) {
    const site = domainOf(visit);
    sitesByCount.set(site, (sitesByCount.get(site) ?? 0) + 1);
  }
  const singleProfileSites = [...siteProfiles.entries()].filter(([site, set]) => set.size === 1 && (sitesByCount.get(site) ?? 0) >= 5);
  return { total, profiles, singleProfileCount: singleProfileSites.length, singleProfileExamples: singleProfileSites.slice(0, 3).map(([site, set]) => ({ site, profile: [...set][0] })) };
}

/** Weekday × local hour counts over the last `weeks`, Monday first. */
export function rhythmHeatmap(visits, { now = Date.now(), weeks = 8 } = {}) {
  const from = now - weeks * WEEK_MS;
  const cells = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const order = [1, 2, 3, 4, 5, 6, 0];
  let max = 0;
  for (const visit of inRange(visits, { from, to: now })) {
    const when = new Date(visit.visitedMs);
    const row = order.indexOf(when.getDay());
    cells[row][when.getHours()] += 1;
    if (cells[row][when.getHours()] > max) max = cells[row][when.getHours()];
  }
  return { rows: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], cells, max };
}

/** Search your own visits: distinct URLs matching, most visited first. */
export function recall(visits, query, { limit = 8 } = {}) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle === '') return [];
  const map = new Map();
  for (const visit of visits) {
    if (visit.legacy === true) continue;
    if (!`${visit.url} ${visit.host}`.toLowerCase().includes(needle)) continue;
    const row = map.get(visit.url) ?? { url: visit.url, host: visit.host || hostOf(visit.url), visits: 0, lastMs: visit.visitedMs };
    row.visits += 1;
    if (visit.visitedMs > row.lastMs) row.lastMs = visit.visitedMs;
    map.set(visit.url, row);
  }
  return [...map.values()].sort((left, right) => right.visits - left.visits).slice(0, limit);
}
