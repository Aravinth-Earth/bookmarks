/**
 * The collector — every visit this browser opened, kept as it happened.
 *
 * One navigation is one visit: `{ seq, url, host, visitedMs, private, source }`. Nothing is folded, capped or
 * counted into another row at capture time. A site, a host, a page, a day or an hour is a question asked when the
 * list is read, so changing how the list is drawn never rewrites what is stored and never loses a visit.
 *
 * Nothing here measures time spent on a page. A visit is the moment a document finished loading and the address it
 * loaded; how long it stayed open and which tab was in front are not asked and not stored.
 *
 * The visits live in their own append-only store (IndexedDB in the browser), keyed `v:<seq>`. The small policy and
 * the pre-visit aggregate rows stay in the ordinary key-value store beside it. Old rows (`u:<url>`, one per address
 * with a count) are kept once and marked `legacy: true`: they are a count with no per-visit times and are never
 * expanded into visits.
 *
 * Every function is over an injected store and an injected clock, so `node --test` runs the whole thing without a
 * browser. Every mutation runs through one promise chain, so a tab event and a restore of ten tabs cannot land on
 * each other.
 *
 * No row here is ever encrypted or synced. The list is plain text on this device, and leaving it here is what
 * makes "collected links are local only" true without a single conditional about sync.
 */

import { canonicalUrl, DEFAULT_POLICY, isExcluded, normalizePolicy } from './policy.js';

export const MAX_VISIT_ROWS = 10_000_000;

export const LEGACY_PREFIX = 'u:';
export const LEGACY_MAP_KEY = 'items';
export const POLICY_KEY = 'policy';
export const VISIT_PREFIX = 'v:';
export const VISIT_SEQ_KEY = 'seq';
export const IMPORT_PREFIX = 'i:';
export const PROMOTED_KEY = 'promoted';

const DAY_MS = 86_400_000;
const legacyKey = (url) => `${LEGACY_PREFIX}${url}`;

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

  /** Every visit on the store, oldest first. */
  async function readVisits() {
    const stored = (await visits.all()) ?? {};
    return Object.values(stored)
      .filter((value) => value && typeof value === 'object' && typeof value.seq === 'number' && typeof value.url === 'string')
      .sort((left, right) => left.seq - right.seq);
  }

  async function headSeq() {
    const value = await visits.get(VISIT_SEQ_KEY);
    return Number.isInteger(value) && value >= 0 ? value : 0;
  }

  async function readPromoted() {
    const value = await persistent.get(PROMOTED_KEY);
    return value && typeof value === 'object' ? value : {};
  }

  /**
   * The per-address view the rest of the app reads: counts and first/last sighting derived from the visit rows,
   * plus the legacy rows marked as such. Nothing here is stored; it is recomputed from the visits each time.
   */
  function deriveItems(visitList, legacyRows, promoted) {
    const byUrl = new Map();

    for (const visit of visitList) {
      const seen = byUrl.get(visit.url);
      if (seen === undefined) {
        byUrl.set(visit.url, {
          url: visit.url,
          host: visit.host || hostOf(visit.url),
          visits: 1,
          firstSeenAt: stamp(visit.visitedMs),
          lastSeenAt: stamp(visit.visitedMs),
          private: visit.private === true
        });
        continue;
      }
      seen.visits += 1;
      const at = stamp(visit.visitedMs);
      if (at < seen.firstSeenAt) seen.firstSeenAt = at;
      if (at > seen.lastSeenAt) seen.lastSeenAt = at;
      if (visit.private === true) seen.private = true;
    }

    for (const [url, row] of Object.entries(legacyRows)) {
      if (!byUrl.has(url)) {
        byUrl.set(url, { ...row, legacy: true });
      } else {
        /* A legacy row and live visits for the same address are two things: the count stays a legacy total and
           the visits stay visits. They are kept apart so nothing adds a fabricated timestamp to the legacy count. */
        byUrl.set(url, { ...byUrl.get(url) });
      }
    }

    for (const [url, item] of byUrl) {
      const mark = promoted[url];
      if (mark) byUrl.set(url, { ...item, promotedAt: mark.promotedAt, promotedVisits: mark.promotedVisits });
    }

    return byUrl;
  }

  /** Delete the visits and legacy rows an exclusion covers, unless the exclusion said to keep what is there. */
  async function sweepExclusions(policy) {
    const blocking = (policy.exclude ?? []).filter((entry) => entry?.keepRows !== true);
    if (blocking.length === 0) return 0;

    const gone = [];
    for (const visit of await readVisits()) {
      if (isExcluded(visit.url, blocking)) gone.push(`${VISIT_PREFIX}${visit.seq}`);
    }
    const legacy = await readLegacy();
    for (const url of Object.keys(legacy)) {
      if (isExcluded(url, blocking)) gone.push(legacyKey(url));
    }

    if (gone.length > 0) {
      const visitKeys = gone.filter((key) => key.startsWith(VISIT_PREFIX));
      const legacyKeys = gone.filter((key) => key.startsWith(LEGACY_PREFIX));
      if (visitKeys.length > 0) await visits.removeMany(visitKeys);
      if (legacyKeys.length > 0) await persistent.removeMany(legacyKeys);
    }
    return gone.length;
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
    if (isExcluded(seen, policy.exclude)) return 'excluded';

    const seq = (await headSeq()) + 1;
    await visits.putMany({
      [`${VISIT_PREFIX}${seq}`]: {
        seq,
        url: seen,
        host: hostOf(seen),
        visitedMs: at,
        private: incognito === true,
        source: 'capture'
      },
      [VISIT_SEQ_KEY]: seq
    });
    return 'captured';
  }

  /** What the page shows: the derived per-address rows at or above the visit floor. */
  async function listInner() {
    const policy = await readPolicy();
    const legacy = await readLegacy();
    const blocking = (policy.exclude ?? []).filter((entry) => entry?.keepRows !== true);
    const visitList = (await readVisits()).filter((visit) => !isExcluded(visit.url, blocking));
    const promoted = await readPromoted();
    const items = [...deriveItems(visitList, legacy, promoted).values()]
      .filter((item) => !isExcluded(item.url, blocking))
      .map((item) => ({ ...item }));

    return { policy, items, visits: visitList, seq: await headSeq() };
  }

  /**
   * A snapshot for the vault page: the policy, the derived rows, and only the visits newer than `since`.
   * A `since` past the head means the extension's store was cleared; `reset: true` tells the page to start over.
   */
  async function snapshotInner({ since = 0 } = {}) {
    const { policy, items, visits: all, seq } = await listInner();
    const floor = Number.isInteger(since) && since > 0 ? since : 0;
    const reset = floor > seq;
    return {
      policy,
      items,
      visits: reset || floor === 0 ? all : all.filter((visit) => visit.seq > floor),
      seq,
      ...(reset ? { reset: true } : {})
    };
  }

  /**
   * Mark rows the vault now holds, and keep them.
   *
   * A promoted row is not deleted: the extension keeps counting the address, and the vault's own count is this
   * device's slot, so a later visit to the same host still arrives there. Deleting the row would throw away the
   * only count that exists before the vault has one, and would make the second promotion of a host look new.
   */
  async function markPromotedInner(urls) {
    const list = Array.isArray(urls) ? urls : [];
    const { items } = await listInner();
    const counts = new Map(items.map((item) => [item.url, item.visits]));
    const promoted = { ...(await readPromoted()) };
    let marked = 0;
    const at = stamp(now());
    for (const raw of list) {
      const url = canonicalUrl(raw);
      if (url === null || promoted[url]) continue;
      promoted[url] = { promotedAt: at, promotedVisits: counts.get(url) ?? 0 };
      marked += 1;
    }
    if (marked > 0) await persistent.put(PROMOTED_KEY, promoted);
    return marked;
  }

  /** Forget these addresses: every visit to them and any legacy row. */
  async function forgetInner(urls) {
    const wanted = new Set((Array.isArray(urls) ? urls : []).map(canonicalUrl).filter((url) => url !== null));
    if (wanted.size === 0) return 0;

    const visitKeys = (await readVisits())
      .filter((visit) => wanted.has(visit.url))
      .map((visit) => `${VISIT_PREFIX}${visit.seq}`);
    if (visitKeys.length > 0) await visits.removeMany(visitKeys);

    const legacy = await readLegacy();
    const legacyKeys = [...wanted].filter((url) => legacy[url] !== undefined).map(legacyKey);
    if (legacyKeys.length > 0) await persistent.removeMany(legacyKeys);

    const promoted = { ...(await readPromoted()) };
    let dropped = false;
    for (const url of wanted) {
      if (promoted[url]) {
        delete promoted[url];
        dropped = true;
      }
    }
    if (dropped) await persistent.put(PROMOTED_KEY, promoted);

    return visitKeys.length + legacyKeys.length;
  }

  /**
   * Append imported history visits. Each entry is `{ url, visitedMs, visitId? }`; a browser visit id makes the
   * import idempotent, so re-running a history import adds only what is new. Returns counts, never throws.
   */
  async function importVisitsInner(entries) {
    const counts = { imported: 0, duplicate: 0, excluded: 0, invalid: 0 };
    const policy = await readPolicy();
    if (!policy.enabled) return { counts };

    const list = Array.isArray(entries) ? entries : [];
    const writes = {};
    const markers = {};
    let seq = await headSeq();
    const seenInBatch = new Set();

    for (const raw of list) {
      const entry = raw && typeof raw === 'object' ? raw : null;
      const seen = canonicalUrl(entry?.url);
      if (seen === null) {
        counts.invalid += 1;
        continue;
      }
      if (isSkipped(seen)) {
        counts.excluded += 1;
        continue;
      }
      if (isExcluded(seen, policy.exclude)) {
        counts.excluded += 1;
        continue;
      }

      const when = Number.isFinite(entry.visitedMs) ? entry.visitedMs : entry.visitTime;
      if (!Number.isFinite(when) || when < 0) {
        counts.invalid += 1;
        continue;
      }

      const visitId = typeof entry.visitId === 'string' || typeof entry.visitId === 'number' ? String(entry.visitId) : null;
      if (visitId !== null) {
        if (seenInBatch.has(visitId) || (await visits.get(`${IMPORT_PREFIX}${visitId}`)) !== undefined) {
          counts.duplicate += 1;
          continue;
        }
        seenInBatch.add(visitId);
      }

      seq += 1;
      writes[`${VISIT_PREFIX}${seq}`] = {
        seq,
        url: seen,
        host: hostOf(seen),
        visitedMs: Math.trunc(when),
        private: false,
        source: 'import',
        ...(visitId !== null ? { visitId } : {})
      };
      if (visitId !== null) markers[`${IMPORT_PREFIX}${visitId}`] = seq;
      counts.imported += 1;
    }

    if (counts.imported > 0) {
      await visits.putMany({ ...writes, ...markers, [VISIT_SEQ_KEY]: seq });
    }
    return { counts };
  }

  /**
   * Change the policy and apply its exclusions to what is already held: an exclusion that only stopped future
   * visits would leave the visits the person just decided to hide in the list. A change of grouping is not a
   * policy change at all — nothing is stored per rule.
   */
  async function setPolicyInner(patch) {
    const current = await readPolicy();
    const next = await writePolicy({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
    await sweepExclusions(next);
    return next;
  }

  async function excludeInner(entries, { keep = false } = {}) {
    const current = await readPolicy();
    const added = Array.isArray(entries) ? entries : [];
    const next = await writePolicy({
      ...current,
      exclude: [...current.exclude, ...added.map((entry) => (keep ? { ...entry, keepRows: true } : entry))]
    });
    await sweepExclusions(next);
    return next;
  }

  /**
   * Forget the visits the vault has already saved, named by sequence.
   *
   * Only `v:<seq>` rows go: legacy totals, policy, promotion marks and import markers are not visits the vault
   * copied, so an acknowledgement is never allowed to touch them.
   */
  async function ackInner(seqs) {
    const stored = (await visits.all()) ?? {};
    const keys = [...new Set(Array.isArray(seqs) ? seqs : [])]
      .filter((seq) => Number.isInteger(seq))
      .map((seq) => `${VISIT_PREFIX}${seq}`)
      .filter((key) => stored[key] !== undefined);
    if (keys.length > 0) await visits.removeMany(keys);
    return { removed: keys.length };
  }

  /** Delete everything collected: the visits, the legacy rows and the promotion marks. The policy stays. */
  async function clearInner() {
    const stored = (await visits.all()) ?? {};
    const visitKeys = Object.keys(stored).filter((key) => key.startsWith(VISIT_PREFIX) || key.startsWith(IMPORT_PREFIX));
    if (visitKeys.length > 0) await visits.removeMany(visitKeys);
    await visits.remove(VISIT_SEQ_KEY);

    const legacy = await readLegacy();
    const legacyKeys = Object.keys(legacy).map(legacyKey);
    if (legacyKeys.length > 0) await persistent.removeMany(legacyKeys);
    await persistent.remove(PROMOTED_KEY);
    return 0;
  }

  /**
   * Apply what the policy and the store allow to keep: exclusions first, then the retention window and row cap.
   * Capture and import stay append-only; the six-hourly tidy is what makes room.
   */
  async function tidyInner() {
    const policy = await readPolicy();
    await sweepExclusions(policy);

    let visitList = await readVisits();
    if (policy.retentionDays > 0) {
      const cutoff = now() - policy.retentionDays * DAY_MS;
      const expiredVisits = visitList.filter((visit) => visit.visitedMs < cutoff);
      if (expiredVisits.length > 0) {
        await visits.removeMany(expiredVisits.map((visit) => `${VISIT_PREFIX}${visit.seq}`));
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
      /* Newest moment wins, with the higher sequence breaking ties, so a restored batch keeps its latest rows. */
      const ordered = [...visitList].sort((left, right) => right.visitedMs - left.visitedMs || right.seq - left.seq);
      const gone = ordered.slice(maxVisits).map((visit) => `${VISIT_PREFIX}${visit.seq}`);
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
      ...visits.map((visit) => ({ ...visit }))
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

    const held = new Set((await readVisits()).map((visit) => `${visit.url}|${visit.visitedMs}`));
    let seq = await headSeq();
    const visitWrites = {};
    let addedVisits = 0;
    let skippedVisits = 0;
    for (const entry of visitEntries) {
      const url = canonicalUrl(entry.url);
      const when = entry.visitedMs;
      if (url === null || !Number.isFinite(when) || when < 0) {
        skippedVisits += 1;
        continue;
      }
      const atMs = Math.trunc(when);
      const stampKey = `${url}|${atMs}`;
      if (held.has(stampKey)) {
        skippedVisits += 1;
        continue;
      }
      held.add(stampKey);
      seq += 1;
      visitWrites[`${VISIT_PREFIX}${seq}`] = {
        seq,
        url,
        host: hostOf(url),
        visitedMs: atMs,
        private: entry.private === true,
        source: typeof entry.source === 'string' && entry.source !== '' ? entry.source : 'capture'
      };
      addedVisits += 1;
    }
    if (addedVisits > 0) await visits.putMany({ ...visitWrites, [VISIT_SEQ_KEY]: seq });

    return {
      counts: {
        added: counts.added + addedVisits,
        merged: counts.merged,
        skipped: counts.skipped + skippedVisits
      }
    };
  }

  return {
    capture: (url, options) => exclusive(() => captureInner(url, options)),
    list: () => exclusive(() => listInner()),
    snapshot: (options) => exclusive(() => snapshotInner(options)),
    backup: () => exclusive(() => backupInner()),
    restore: (entries) => exclusive(() => restoreInner(entries)),
    ack: (seqs) => exclusive(() => ackInner(seqs)),
    forget: (urls) => exclusive(() => forgetInner(urls)),
    promote: (urls) => exclusive(() => markPromotedInner(urls)),
    importVisits: (entries) => exclusive(() => importVisitsInner(entries)),
    dismiss: (urls) => exclusive(() => forgetInner(urls)),
    setPolicy: (patch) => exclusive(() => setPolicyInner(patch)),
    exclude: (entries, options) => exclusive(() => excludeInner(entries, options)),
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

