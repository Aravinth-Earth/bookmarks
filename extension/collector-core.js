/**
 * The collector — every visit this browser opened, kept as it happened.
 *
 * One navigation is one visit: `{ url, visitedMs }`, kept under the key `v:<url>@<visitedMs>`. Nothing is folded,
 * capped or counted into another row at capture time; a visit is its own identity (the address and the moment), so
 * the same visit delivered twice is one key written twice and no counter or cursor has to say what is new.
 *
 * Nothing here measures time spent on a page. A visit is the moment a document finished loading and the address it
 * loaded; how long it stayed open and which tab was in front are not asked and not stored.
 *
 * The visits live in their own store (IndexedDB in the browser). The small policy and the pre-visit aggregate rows
 * stay in the ordinary key-value store beside it: old rows (`u:<url>`, one address with a count and no times) are
 * kept once as legacy counts and are never expanded into visits.
 *
 * Every function is over an injected store and an injected clock, so `node --test` runs the whole thing without a
 * browser. Every mutation runs through one promise chain, so a tab event and a restore of ten tabs cannot land on
 * each other.
 *
 * No row here is ever encrypted or synced. The list is plain text on this device, and leaving it here is what
 * makes "collected links are local only" true without a single conditional about sync.
 */

import { canonicalUrl, DEFAULT_POLICY, normalizePolicy } from './policy.js';

export const MAX_VISIT_ROWS = 10_000_000;

export const LEGACY_PREFIX = 'u:';
export const LEGACY_MAP_KEY = 'items';
export const POLICY_KEY = 'policy';
export const VISIT_PREFIX = 'v:';

const DAY_MS = 86_400_000;
const legacyKey = (url) => `${LEGACY_PREFIX}${url}`;
/* A visit is its own key: the address and the moment. Two visits to one page at two times are two keys, and the
   same visit delivered twice is one key written twice — nothing else is needed to tell them apart. */
const visitKey = (url, visitedMs) => `${VISIT_PREFIX}${url}@${visitedMs}`;

function stamp(ms) {
  return new Date(ms).toISOString();
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function createCollector({ persistent, visits = persistent, now = Date.now, maxVisits = MAX_VISIT_ROWS, skipOrigins = [], skipHosts = [] }) {
  /* The vault's own pages are never a visit. The app is a public address like any other, so every reload of it was a
     visit the person never meant to count; the origins come from the manifest, not from a second list. A local vault
     runs on whichever port the developer's server picked, and a match pattern cannot name a port, so the host is
     compared without one for the loopback entries. */
  const skipped = new Set(skipOrigins);
  const skippedHosts = new Set(skipHosts);
  const isSkipped = (url) => {
    const parsed = new URL(url);
    return skipped.has(parsed.origin) || skippedHosts.has(`${parsed.protocol}//${parsed.hostname}`);
  };

  /* One write at a time, in arrival order. The chain never rejects, so a refused visit cannot poison the next. */
  let chain = Promise.resolve();
  function exclusive(step) {
    const run = chain.then(step, step);
    chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function readPolicy() {
    return normalizePolicy((await persistent.get(POLICY_KEY)) ?? DEFAULT_POLICY);
  }

  async function writePolicy(policy) {
    const normalized = normalizePolicy(policy);
    await persistent.put(POLICY_KEY, normalized);
    return normalized;
  }

  /** The pre-visit aggregate rows, keyed by address. A build before rows split one map; it is split once here. */
  async function readLegacy() {
    const stored = (await persistent.all()) ?? {};
    const rows = {};

    for (const [key, value] of Object.entries(stored)) {
      if (key.startsWith(LEGACY_PREFIX) && value && typeof value === 'object' && value.url) rows[value.url] = value;
    }

    const map = stored[LEGACY_MAP_KEY];
    if (map && typeof map === 'object') {
      const carried = Object.values(map).filter((row) => row && typeof row === 'object' && row.url);
      if (carried.length > 0) {
        const entries = {};
        for (const row of carried) if (!rows[row.url]) entries[legacyKey(row.url)] = row;
        if (Object.keys(entries).length > 0) await persistent.putMany(entries);
        for (const row of carried) rows[row.url] ??= row;
      }
      await persistent.remove(LEGACY_MAP_KEY);
    }

    return rows;
  }

  /** Every visit on the store, oldest first, each with the key it is kept under. */
  async function readVisits() {
    const stored = (await visits.all()) ?? {};
    return Object.entries(stored)
      .filter(([key, value]) => key.startsWith(VISIT_PREFIX) && value && typeof value === 'object' && typeof value.url === 'string' && Number.isFinite(value.visitedMs))
      .map(([key, value]) => ({ ...value, key }))
      .sort((left, right) => left.visitedMs - right.visitedMs);
  }

  /**
   * One visit. Returns a word, never throws: a tab event handler that throws is a tab the person cannot use, and a
   * refusal here is an answer, not an error.
   */
  async function captureInner(url, { incognito = false, at = now() } = {}) {
    const policy = await readPolicy();
    if (!policy.enabled) return 'off';
    if (Number(policy.pausedUntil) > now()) return 'paused';

    const seen = canonicalUrl(url);
    if (seen === null) return 'invalid';
    if (isSkipped(seen)) return 'skipped';
    if (incognito && !policy.includeIncognito) return 'incognito';

    const atMs = Math.trunc(at);
    await visits.putMany({ [visitKey(seen, atMs)]: { url: seen, visitedMs: atMs } });
    return 'captured';
  }

  /** What the page reads: the policy, every visit in the buffer, and the legacy counted rows. */
  async function listInner() {
    const policy = await readPolicy();
    const legacy = Object.values(await readLegacy());
    const visitList = await readVisits();
    return { policy, legacy, visits: visitList };
  }

  /** A snapshot for the vault page: the policy, the whole buffer and the legacy rows. */
  async function snapshotInner() {
    return listInner();
  }

  /** Forget these addresses: every visit to them and any legacy row. */
  async function forgetInner(urls) {
    const wanted = new Set((Array.isArray(urls) ? urls : []).map(canonicalUrl).filter((url) => url !== null));
    if (wanted.size === 0) return 0;

    const visitKeys = (await readVisits()).filter((visit) => wanted.has(visit.url)).map((visit) => visit.key);
    if (visitKeys.length > 0) await visits.removeMany(visitKeys);

    const legacy = await readLegacy();
    const legacyKeys = [...wanted].filter((url) => legacy[url] !== undefined).map(legacyKey);
    if (legacyKeys.length > 0) await persistent.removeMany(legacyKeys);

    return visitKeys.length + legacyKeys.length;
  }

  /**
   * Append imported history visits. Each entry is `{ url, visitedMs }`; a visit's own address and moment are its
   * key, so re-running an import writes the same keys again and adds only what is new. Returns counts, never throws.
   */
  async function importVisitsInner(entries) {
    const counts = { imported: 0, duplicate: 0, skipped: 0, invalid: 0 };
    const policy = await readPolicy();
    if (!policy.enabled) return { counts };

    const list = Array.isArray(entries) ? entries : [];
    const writes = {};
    const seenInBatch = new Set();

    for (const raw of list) {
      const entry = raw && typeof raw === 'object' ? raw : null;
      const seen = canonicalUrl(entry?.url);
      if (seen === null) {
        counts.invalid += 1;
        continue;
      }
      if (isSkipped(seen)) {
        counts.skipped += 1;
        continue;
      }

      const when = Number.isFinite(entry.visitedMs) ? entry.visitedMs : entry.visitTime;
      if (!Number.isFinite(when) || when < 0) {
        counts.invalid += 1;
        continue;
      }

      const atMs = Math.trunc(when);
      const key = visitKey(seen, atMs);
      if (seenInBatch.has(key) || writes[key] !== undefined || (await visits.get(key)) !== undefined) {
        counts.duplicate += 1;
        continue;
      }
      seenInBatch.add(key);
      writes[key] = { url: seen, visitedMs: atMs };
      counts.imported += 1;
    }

    if (counts.imported > 0) await visits.putMany(writes);
    return { counts };
  }

  /** Change the policy: what counts, whether private windows count, the pause and the retention window. */
  async function setPolicyInner(patch) {
    const current = await readPolicy();
    return writePolicy({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  }

  /**
   * Forget the visits the vault has already saved, named by their keys.
   *
   * Only `v:` rows go: legacy totals and the policy are not visits the vault copied, so an acknowledgement is
   * never allowed to touch them.
   */
  async function ackInner(keys) {
    const stored = (await visits.all()) ?? {};
    const wanted = [...new Set(Array.isArray(keys) ? keys : [])]
      .filter((key) => typeof key === 'string' && key.startsWith(VISIT_PREFIX))
      .filter((key) => stored[key] !== undefined);
    if (wanted.length > 0) await visits.removeMany(wanted);
    return { removed: wanted.length };
  }

  /** Delete everything collected: the visits, the legacy rows and the promotion marks. The policy stays. */
  async function clearInner() {
    const stored = (await visits.all()) ?? {};
    const visitKeys = Object.keys(stored).filter((key) => key.startsWith(VISIT_PREFIX));
    if (visitKeys.length > 0) await visits.removeMany(visitKeys);

    const legacy = await readLegacy();
    const legacyKeys = Object.keys(legacy).map(legacyKey);
    if (legacyKeys.length > 0) await persistent.removeMany(legacyKeys);
    return 0;
  }

  /**
   * Apply what the policy and the store allow to keep: exclusions first, then the retention window and row cap.
   * Capture and import stay append-only; the six-hourly tidy is what makes room.
   */
  async function tidyInner() {
    const policy = await readPolicy();

    let visitList = await readVisits();
    if (policy.retentionDays > 0) {
      const cutoff = now() - policy.retentionDays * DAY_MS;
      const expiredVisits = visitList.filter((visit) => visit.visitedMs < cutoff);
      if (expiredVisits.length > 0) {
        await visits.removeMany(expiredVisits.map((visit) => visit.key));
        visitList = visitList.filter((visit) => visit.visitedMs >= cutoff);
      }

      /* A legacy row has no per-visit times, so its last sighting decides; an unparseable one is left alone. */
      const legacy = await readLegacy();
      const expiredLegacy = Object.keys(legacy).filter((url) => {
        const seenAt = parseStamp(legacy[url].lastSeenAt);
        return seenAt !== null && seenAt < cutoff;
      });
      if (expiredLegacy.length > 0) await persistent.removeMany(expiredLegacy.map(legacyKey));
    }

    if (visitList.length > maxVisits) {
      const ordered = [...visitList].sort((left, right) => right.visitedMs - left.visitedMs);
      const gone = ordered.slice(maxVisits).map((visit) => visit.key);
      if (gone.length > 0) await visits.removeMany(gone);
      visitList = ordered.slice(0, maxVisits);
    }
    return visitList.length;
  }

  /**
   * The collected rows in the store, sorted by address so a backup file is stable from one export to the next.
   *
   * A backup carries what the collector holds: every visit row with its own time, and every legacy row (the counted
   * rows written before the visit log). `list()` is not used — the backup keeps the rows a visit floor or a view
   * setting hides too.
   */
  async function backupInner() {
    const legacy = await readLegacy();
    const visits = await readVisits();
    const rows = [
      ...Object.values(legacy).map((row) => ({ ...row })),
      ...visits.map((visit) => ({ url: visit.url, visitedMs: visit.visitedMs }))
    ];
    return rows.sort(
      (left, right) => left.url.localeCompare(right.url) || (left.visitedMs ?? 0) - (right.visitedMs ?? 0)
    );
  }

  /**
   * Put the rows of a backup back.
   *
   * A surfaced row from before the visit log has `visits` and is restored as a legacy row (the larger count wins,
   * as it always did). A visit carries its own `visitedMs` and is appended as a visit; one already held at the same
   * address and moment is not added twice, so restoring the same file twice changes nothing.
   */
  async function restoreInner(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const legacyEntries = [];
    const visitEntries = [];
    for (const raw of list) {
      const entry = raw && typeof raw === 'object' ? raw : null;
      if (entry === null) continue;
      if (Number.isFinite(entry.visitedMs)) visitEntries.push(entry);
      else legacyEntries.push(entry);
    }

    const legacy = await readLegacy();
    const { items, counts } = restoreRows({ entries: legacyEntries, items: legacy });
    const writes = {};
    for (const [url, row] of Object.entries(items)) {
      const before = legacy[url];
      if (before && JSON.stringify(before) === JSON.stringify(row)) continue;
      writes[legacyKey(url)] = row;
    }
    if (Object.keys(writes).length > 0) await persistent.putMany(writes);

    const held = new Set((await readVisits()).map((visit) => visit.key));
    const visitWrites = {};
    let addedVisits = 0;
    let skippedVisits = 0;
    let duplicateVisits = 0;
    for (const entry of visitEntries) {
      const url = canonicalUrl(entry.url);
      const when = entry.visitedMs;
      if (url === null || !Number.isFinite(when) || when < 0) {
        skippedVisits += 1;
        continue;
      }
      const atMs = Math.trunc(when);
      const key = visitKey(url, atMs);
      if (held.has(key)) {
        /* Already in the buffer: not an unreadable row, just one this device already has. */
        duplicateVisits += 1;
        continue;
      }
      held.add(key);
      visitWrites[key] = { url, visitedMs: atMs };
      addedVisits += 1;
    }
    if (addedVisits > 0) await visits.putMany(visitWrites);

    return {
      counts: {
        added: counts.added + addedVisits,
        merged: counts.merged,
        skipped: counts.skipped + skippedVisits,
        duplicate: (counts.duplicate ?? 0) + duplicateVisits
      }
    };
  }

  return {
    capture: (url, options) => exclusive(() => captureInner(url, options)),
    list: () => exclusive(() => listInner()),
    snapshot: () => exclusive(() => snapshotInner()),
    backup: () => exclusive(() => backupInner()),
    restore: (entries) => exclusive(() => restoreInner(entries)),
    ack: (keys) => exclusive(() => ackInner(keys)),
    forget: (urls) => exclusive(() => forgetInner(urls)),
    importVisits: (entries) => exclusive(() => importVisitsInner(entries)),
    dismiss: (urls) => exclusive(() => forgetInner(urls)),
    setPolicy: (patch) => exclusive(() => setPolicyInner(patch)),
    clear: () => exclusive(() => clearInner()),
    tidy: () => exclusive(() => tidyInner())
  };
}
/** A timestamp string (or epoch milliseconds) from a backup, or null when it is not a time. */
function parseStamp(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/**
 * Put the rows of a backup back, keeping each address where it was rather than folding it under today's rules.
 *
 * A restore is not a history import: the file is the list this collector itself wrote, so the row's own URL,
 * count, first and last dates and private flag cross as they were. Re-importing the same file does not double a
 * count — an address already held takes the larger count, the earlier first sighting and the later last sighting —
 * so a backup can be restored over a working list without turning its numbers into fiction.
 */
export function restoreRows({ entries = [], items = {} } = {}) {
  const counts = { added: 0, merged: 0, skipped: 0 };
  const rows = {};
  for (const [key, row] of Object.entries(items && typeof items === 'object' ? items : {})) {
    if (row && typeof row === 'object' && typeof row.url === 'string') rows[key] = row;
  }

  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = raw && typeof raw === 'object' ? raw : null;
    const url = canonicalUrl(entry?.url);
    const visits = entry?.visits;
    if (url === null || !Number.isInteger(visits) || visits < 1) {
      counts.skipped += 1;
      continue;
    }

    const firstMs = parseStamp(entry.firstSeenAt);
    const lastMs = parseStamp(entry.lastSeenAt);
    if (firstMs === null || lastMs === null) {
      counts.skipped += 1;
      continue;
    }
    const firstSeenAt = stamp(Math.min(firstMs, lastMs));
    const lastSeenAt = stamp(Math.max(firstMs, lastMs));
    const priv = entry.private === true;

    let promotedAt;
    let promotedVisits;
    const promotedMs = parseStamp(entry.promotedAt);
    if (promotedMs !== null && Number.isInteger(entry.promotedVisits) && entry.promotedVisits >= 0) {
      promotedAt = stamp(promotedMs);
      promotedVisits = Math.min(entry.promotedVisits, visits);
    }

    const existing = rows[url];
    if (existing === undefined) {
      rows[url] = {
        url,
        host: new URL(url).hostname,
        visits,
        firstSeenAt,
        lastSeenAt,
        private: priv,
        ...(promotedAt ? { promotedAt, promotedVisits } : {})
      };
      counts.added += 1;
      continue;
    }

    const beforeVisits = Number.isInteger(existing.visits) ? existing.visits : 0;
    const existingFirst = parseStamp(existing.firstSeenAt);
    const existingLast = parseStamp(existing.lastSeenAt);
    const mergedFirst =
      existingFirst === null ? firstSeenAt : stamp(Math.min(existingFirst, Date.parse(firstSeenAt)));
    const mergedLast =
      existingLast === null ? lastSeenAt : stamp(Math.max(existingLast, Date.parse(lastSeenAt)));

    let mergedPromotedAt = typeof existing.promotedAt === 'string' ? existing.promotedAt : undefined;
    let mergedPromotedVisits = Number.isInteger(existing.promotedVisits) ? existing.promotedVisits : undefined;
    if (promotedAt) {
      if (!mergedPromotedAt || Date.parse(promotedAt) < Date.parse(mergedPromotedAt)) mergedPromotedAt = promotedAt;
      mergedPromotedVisits = Math.max(mergedPromotedVisits ?? 0, promotedVisits ?? 0);
    }

    const latestWins = existingLast === null || Date.parse(lastSeenAt) >= existingLast;
    rows[url] = {
      ...existing,
      url,
      host: typeof existing.host === 'string' && existing.host !== '' ? existing.host : new URL(url).hostname,
      visits: Math.max(beforeVisits, visits),
      firstSeenAt: mergedFirst,
      lastSeenAt: mergedLast,
      private: latestWins ? priv : existing.private === true,
      ...(mergedPromotedAt ? { promotedAt: mergedPromotedAt, promotedVisits: mergedPromotedVisits ?? 0 } : {})
    };
    counts.merged += 1;
  }

  return { items: rows, counts };
}

