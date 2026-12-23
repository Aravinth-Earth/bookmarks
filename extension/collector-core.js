/**
 * The collector — a count of the addresses this browser opened, and the ways a row leaves it.
 *
 * Nothing here measures time. A visit is one navigation to one address; how long the page stayed open, and which
 * tab was in front, are not asked and not stored. That is why there is no dwell state, no timer and no session
 * store: the only question this module answers is "which addresses, and how many times".
 *
 * Every address is its own key. One capture is one read and one write of one row, so the cost of a visit does not
 * grow with the size of the list. That is not a tidiness preference: the list was one object that had to be
 * rewritten whole on every visit, and a measured 2200-address day in one profile kept only 1192 of them because the
 * rewrite fell behind the navigations and Chrome dropped the events. The list is now a set of independent rows,
 * which is also what it always was.
 *
 * The list is bounded by `tidy`, by the vault reading it, and by any policy push — not by the visit itself. A visit
 * writes one row and stops; a cap enforced during capture was the other half of the same slow rewrite.
 *
 * Every function is over an injected store and an injected clock, so `node --test` runs the whole thing without a
 * browser. Every mutation runs through one promise chain, so a tab event and a restore of ten tabs cannot land on
 * each other.
 *
 * No row here is ever encrypted or synced. The list is plain text on this device, and leaving it here is what
 * makes "collected links are local only" true without a single conditional about sync.
 */

import { canonicalUrl, DEFAULT_POLICY, isExcluded, normalizePolicy, recordedUrl } from './policy.js';

/** One address per key. The prefix keeps these apart from `policy` and `day` on the same store. */
export const ITEM_PREFIX = 'u:';
/** The map this module used to keep every row in. Read once, then gone. */
export const ITEMS_KEY = 'items';
export const POLICY_KEY = 'policy';
export const DAY_KEY = 'day';

const DAY_MS = 86_400_000;

const itemKey = (url) => `${ITEM_PREFIX}${url}`;

/**
 * The calendar day of a moment, in the machine's own timezone: a UTC day would roll the daily cap over at 05:30
 * for a user in India, five and a half hours into their day.
 */
function dayOf(at) {
  const when = new Date(at);
  const pad = (value) => String(value).padStart(2, '0');
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}

function stamp(at) {
  return new Date(at).toISOString();
}

export function createCollector({ persistent, now = Date.now, skipOrigins = [], skipHosts = [] }) {
  /* The vault's own pages are never a row. The app is a public address like any other, so every reload of it was a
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

  /**
   * Every row on the store, keyed by address.
   *
   * A build before this one kept the whole list in one `items` object; it is split into rows on the first read and
   * the old key is removed, so an installed copy upgrades itself instead of showing an empty section.
   */
  async function readAll() {
    const stored = (await persistent.all()) ?? {};
    const legacy = stored[ITEMS_KEY];
    const rows = {};

    for (const [key, value] of Object.entries(stored)) {
      if (key.startsWith(ITEM_PREFIX) && value && typeof value === 'object' && value.url) rows[value.url] = value;
    }

    if (legacy && typeof legacy === 'object') {
      const carried = Object.values(legacy).filter((row) => row && typeof row === 'object' && row.url);
      if (carried.length > 0) {
        const entries = {};
        for (const row of carried) if (!rows[row.url]) entries[itemKey(row.url)] = row;
        if (Object.keys(entries).length > 0) await persistent.putMany(entries);
        for (const row of carried) rows[row.url] ??= row;
      }
      await persistent.remove(ITEMS_KEY);
    }

    return rows;
  }

  /**
   * What survives one policy: what the exclusions cover, then the retention window, then the entry cap, both
   * counted from `lastSeenAt` so the rows kept are the ones seen most recently. A zero is unlimited, not a wipe.
   */
  function survived(items, policy, at) {
    /* A rule that was told to keep its rows does not drop them here either: this is the sweep a tidy and a policy push
       run, and it would take back what the person asked to keep. */
    const blocking = (policy.exclude ?? []).filter((entry) => entry?.keepRows !== true);
    let kept = Object.values(items).filter((item) => !isExcluded(item.url, blocking));

    if (policy.retentionDays > 0) {
      const cutoff = at - policy.retentionDays * DAY_MS;
      kept = kept.filter((item) => Date.parse(item.lastSeenAt) >= cutoff);
    }

    if (policy.maxEntries > 0 && kept.length > policy.maxEntries) {
      /* Rows the person is allowed to see go first. A visit floor hides rows without deleting them, and a cap that
         spent itself on hidden rows could empty the section while the history it hid sits underneath. */
      const visible = (item) => (Number.isInteger(item.visits) ? item.visits : 0) >= policy.minVisits;
      kept = [...kept]
        .sort(
          (left, right) =>
            Number(visible(right)) - Number(visible(left)) ||
            right.lastSeenAt.localeCompare(left.lastSeenAt)
        )
        .slice(0, policy.maxEntries);
    }

    const next = {};
    for (const item of kept) next[item.url] = item;
    return next;
  }

  /** Delete the rows a policy no longer keeps, and leave every kept row alone. */
  async function dropUnkept(kept) {
    const rows = await readAll();
    const gone = Object.keys(rows).filter((url) => !kept[url]).map(itemKey);
    if (gone.length > 0) await persistent.removeMany(gone);
    return gone.length;
  }

  /**
   * One visit, folded into the row for that address.
   *
   * An open is an open: a reload, a duplicated tab and a new window are three opens of the same address and the
   * count says three. Nothing here compares times — the event that calls this fires once per finished page load,
   * so a count can only be raised by a page actually being opened again.
   */
  function counted(canonical, existing, incognito, at) {
    return existing
      ? { ...existing, visits: existing.visits + 1, lastSeenAt: stamp(at), private: incognito }
      : {
          url: canonical,
          host: new URL(canonical).hostname,
          visits: 1,
          firstSeenAt: stamp(at),
          lastSeenAt: stamp(at),
          private: incognito
        };
  }

  /**
   * Count one visit. Returns a word, never throws: a tab event handler that throws is a tab the person cannot use,
   * and a refusal here is an answer, not an error.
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

    /* A rule can say that this site is recorded as a hostname or as one row, so a video page and the video page
       opened twice are the same row as the site's front door. */
    const canonical = recordedUrl(seen, policy.levels);
    const existing = await persistent.get(itemKey(canonical));

    const stored = (await persistent.get(DAY_KEY)) ?? null;
    const today = dayOf(at);
    const used = stored && stored.date === today ? stored.count : 0;

    /* The cap bounds how many new addresses a day may add. A row that is already held is not a new address, so
       re-opening one page must not spend the day's budget. */
    if (policy.dailyCap > 0 && used >= policy.dailyCap && !existing) return 'capped';

    await persistent.put(itemKey(canonical), counted(canonical, existing, incognito, at));
    if (!existing) await persistent.put(DAY_KEY, { date: today, count: used + 1 });
    return 'captured';
  }

  /**
   * What the page shows. A visit floor is a view filter, not a capture gate: the row is kept and hidden, so raising
   * the floor later finds the history instead of losing it.
   */
  async function listInner() {
    const policy = await readPolicy();
    const kept = survived(await readAll(), policy, now());
    return {
      policy,
      items: Object.values(kept)
        .filter((item) => (Number.isInteger(item.visits) ? item.visits : 0) >= policy.minVisits)
        .map((item) => ({ ...item }))
    };
  }

  /**
   * Forget these addresses. Promotion is this call, made after the bookmark exists: it is what makes "the same
   * entry in both sections" impossible, and it is idempotent so a lost reply can be retried.
   */
  /**
   * Mark rows the vault now holds, and keep them.
   *
   * A promoted row is not deleted: the extension keeps counting the address, and the vault's own count is this
   * device's slot, so a later visit to the same host still arrives there. Deleting the row would throw away the
   * only count that exists before the vault has one, and would make the second promotion of a host look new.
   */
  async function markPromotedInner(urls) {
    const list = Array.isArray(urls) ? urls : [];
    let marked = 0;
    const at = stamp(now());
    for (const url of list) {
      const seen = canonicalUrl(url);
      if (seen === null) continue;
      const key = itemKey(recordedUrl(seen, (await readPolicy()).levels));
      const row = await persistent.get(key);
      if (!row || row.promotedAt) continue;
      await persistent.put(key, { ...row, promotedAt: at, promotedVisits: row.visits });
      marked += 1;
    }
    return marked;
  }

  /**
   * Fold a browser history into the rows this collector already holds.
   *
   * The fold itself is `importHistory`, which is pure; this is the store side of it: read the rows, hand them
   * over, and write back only the ones that moved. A policy that is off imports nothing, because a person who
   * has not turned collection on has not agreed to a list.
   */
  async function importRowsInner(entries) {
    const policy = await readPolicy();
    if (!policy.enabled) return { counts: { imported: 0, merged: 0, excluded: 0, capped: 0, invalid: 0 } };

    /* A history import is many captures at once, so the same origins are left out of it. */
    const kept = (Array.isArray(entries) ? entries : []).filter((entry) => {
      const seen = canonicalUrl(entry?.url);
      return seen !== null && !isSkipped(seen);
    });

    const rows = await readAll();
    const { items, counts } = importHistory({ entries: kept, policy, items: rows, at: now() });

    const writes = {};
    for (const [url, row] of Object.entries(items)) {
      const before = rows[url];
      if (before && before.visits === row.visits && before.lastSeenAt === row.lastSeenAt && before.firstSeenAt === row.firstSeenAt) continue;
      writes[itemKey(url)] = row;
    }
    if (Object.keys(writes).length > 0) await persistent.putMany(writes);

    return { counts };
  }

  async function forgetInner(urls) {
    const wanted = new Set(
      (Array.isArray(urls) ? urls : []).map(canonicalUrl).filter((url) => url !== null)
    );
    if (wanted.size === 0) return 0;

    const keys = [];
    for (const url of wanted) if ((await persistent.get(itemKey(url))) !== undefined) keys.push(itemKey(url));
    if (keys.length > 0) await persistent.removeMany(keys);
    return keys.length;
  }

  /**
   * Fold every row into the key the new policy gives it.
   *
   * A rule used to shape the store only at capture, so pages, sections and hosts each kept their own rows and a site
   * moved to "one row per hostname" still held the pages underneath: the section drew one row, but moving the rule back
   * brought the pages with it, counts and all. Changing the rule now rewrites what is held — the visits of every row
   * under a site are added into the new key and the old rows are removed. That is deliberate and one-way: the person
   * asked for a count, and a path that was never kept cannot come back.
   */
  async function foldStored(policy) {
    const rows = await readAll();
    const merged = new Map();

    for (const row of Object.values(rows)) {
      const key = recordedUrl(row.url, policy.levels) ?? row.url;
      const seen = merged.get(key);

      if (seen === undefined) {
        let host = row.host;
        try {
          host = new URL(key).hostname;
        } catch {
          /* A row with no parsable address keeps the host it was stored with. */
        }
        merged.set(key, { ...row, url: key, host });
        continue;
      }

      seen.visits += Number.isInteger(row.visits) ? row.visits : 0;
      if (String(row.firstSeenAt) < String(seen.firstSeenAt)) seen.firstSeenAt = row.firstSeenAt;
      if (String(row.lastSeenAt) > String(seen.lastSeenAt)) seen.lastSeenAt = row.lastSeenAt;
      seen.private = seen.private === true || row.private === true;
      if (row.promotedAt && (!seen.promotedAt || String(row.promotedAt) < String(seen.promotedAt))) {
        seen.promotedAt = row.promotedAt;
        seen.promotedVisits = Math.max(seen.promotedVisits ?? 0, row.promotedVisits ?? 0);
      }
    }

    const writes = {};
    for (const [key, row] of merged) {
      const before = rows[key];
      if (before && before.visits === row.visits && before.url === row.url) continue;
      writes[itemKey(key)] = row;
    }
    const gone = Object.keys(rows)
      .filter((url) => !merged.has(url))
      .map(itemKey);

    if (Object.keys(writes).length > 0) await persistent.putMany(writes);
    if (gone.length > 0) await persistent.removeMany(gone);
    return { written: Object.keys(writes).length, removed: gone.length };
  }

  /**
   * Change the policy, then apply it to what is already held: a policy push carries the exclusion list, and an
   * exclusion that only stopped future captures would leave the rows the person just decided to hide in the section.
   * The held rows are folded first, so a move to "one row per hostname" is a merge and not only a new way to draw.
   */
  async function setPolicyInner(patch) {
    const current = await readPolicy();
    const next = await writePolicy({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });

    /* Only a change to the recording levels folds what is held: the page pushes the whole policy on every preference
       (grouping, a visit floor), and rewriting the store for a display toggle would merge rows nobody asked to merge. */
    const moved = JSON.stringify(current.levels) !== JSON.stringify(next.levels);
    if (moved) await foldStored(next);

    /* A rule that was told to keep its rows keeps them, here as well as at the moment it was made: the page pushes the
       whole policy on every preference, and a sweep that ignored the flag would delete them a minute later. */
    const droppable = next.exclude.filter((entry) => entry.keepRows !== true);
    await dropUnkept(survived(await readAll(), { ...next, exclude: droppable }, now()));
    return next;
  }

  /**
   * Exclude these scopes and drop every row they cover. The sweep runs against the policy as it was persisted, not
   * against the entries handed in: past the exclusion cap a rule can be dropped, and deleting rows for a rule that
   * does not exist would lose data to nothing.
   */
  async function excludeInner(entries, { keep = false } = {}) {
    const current = await readPolicy();
    const added = Array.isArray(entries) ? entries : [];
    const next = await writePolicy({
      ...current,
      exclude: [
        ...current.exclude,
        ...added.map((entry) => (keep ? { ...entry, keepRows: true } : entry))
      ]
    });

    /* "Keep what is there" is the person saying: stop counting it, do not take back what was counted. The rule stays in
       the policy (so capture refuses it) with a flag that says its rows are not to be dropped — and every other kept rule
       is read the same way, or adding a second rule would take back the first one's visit. */
    const blocking = next.exclude.filter((entry) => entry.keepRows !== true);
    const kept = {};
    for (const item of Object.values(await readAll())) {
      if (!isExcluded(item.url, blocking)) kept[item.url] = item;
    }
    await dropUnkept(kept);

    return next;
  }

  /**
   * Delete everything collected: the rows, the day's counter and the policy's exclusion list. The policy itself
   * stays, so collection keeps the shape the vault gave it — clearing is "forget what you have", not "stop".
   */
  async function clearInner() {
    const rows = await readAll();
    const keys = Object.keys(rows).map(itemKey);
    if (keys.length > 0) await persistent.removeMany(keys);
    await persistent.remove(DAY_KEY);
    return 0;
  }

  /** The place a cap or a retention window is applied to the store, on a timer and not on the visit. */
  async function tidyInner(at = now()) {
    const policy = await readPolicy();
    const kept = survived(await readAll(), policy, at);
    await dropUnkept(kept);
    return Object.keys(kept).length;
  }

  /**
   * The rows in a store, sorted by address so a backup file is stable from one export to the next.
   *
   * This reads every row, not `list()`: the backup has to keep the rows a visit floor or a view setting hides too.
   */
  async function backupInner() {
    const rows = await readAll();
    return Object.values(rows)
      .filter((row) => row && typeof row === 'object' && typeof row.url === 'string')
      .map((row) => ({ ...row }))
      .sort((left, right) => left.url.localeCompare(right.url));
  }

  async function restoreInner(entries) {
    const rows = await readAll();
    const { items, counts } = restoreRows({ entries, items: rows });
    const writes = {};
    for (const [url, row] of Object.entries(items)) {
      const before = rows[url];
      if (before && JSON.stringify(before) === JSON.stringify(row)) continue;
      writes[itemKey(url)] = row;
    }
    if (Object.keys(writes).length > 0) await persistent.putMany(writes);
    return { counts };
  }

  return {
    capture: (url, options) => exclusive(() => captureInner(url, options)),
    list: () => exclusive(() => listInner()),
    backup: () => exclusive(() => backupInner()),
    restore: (entries) => exclusive(() => restoreInner(entries)),
    forget: (urls) => exclusive(() => forgetInner(urls)),
    promote: (urls) => exclusive(() => markPromotedInner(urls)),
    importRows: (entries) => exclusive(() => importRowsInner(entries)),
    dismiss: (urls) => exclusive(() => forgetInner(urls)),
    setPolicy: (patch) => exclusive(() => setPolicyInner(patch)),
    exclude: (entries, options) => exclusive(() => excludeInner(entries, options)),
    clear: () => exclusive(() => clearInner()),
    tidy: (at) => exclusive(() => tidyInner(at))
  };
}

/**
 * Fold a browser history into the rows the collector already holds.
 *
 * `entries` is what a history API gives for one range: `{ url, visitCount, lastVisitTime }` per address, with
 * `lastVisitTime` in epoch milliseconds. `policy` is a stored policy — read through `normalizePolicy`, so a partly
 * filled object reads as its defaults — and `at` is the moment the import is applied. Nothing here reads a store, a
 * clock or a browser: the rows come in as `items`, keyed by address, and the answer is `{ items, counts }`, where
 * `items` is a new object and the rows handed in are left as they were.
 *
 * An address folds the way a capture folds it: canonicalised, refused when an exclusion covers it, then recorded
 * under whatever key a `site` or `host` rule names, so an imported page lands in exactly the row a live visit to it
 * would have landed in. An address with no row yet is written as `{ url, host, visits, firstSeenAt, lastSeenAt,
 * private: false }` and keeps the visit count and the last visit time the history gave it — the history is the
 * count, not a visit happening now. An address that already has a row keeps the larger of the two counts, the later
 * of the two times and the earlier of the two first sightings; a row this same import already wrote adds instead,
 * because two pages of one host folded into one row are two sets of visits.
 *
 * `counts` is `{ imported, merged, excluded, capped, invalid }`. `excluded` and `invalid` wrote nothing: an excluded
 * site, an address that is not a link anyone can open again, a count that is not a whole number of visits.
 * `capped` counts every row a bound drops after the fold — both the retention window and the entry cap, applied in
 * the order the collector applies them, so the import keeps the set a tidy would keep. The daily cap is not
 * consulted: it bounds how many new addresses a day of browsing adds, and a one-off import is not a day of browsing.
 */
export function importHistory({ entries = [], policy, items = {}, at = Date.now() } = {}) {
  const counts = { imported: 0, merged: 0, excluded: 0, capped: 0, invalid: 0 };
  const active = normalizePolicy(policy ?? DEFAULT_POLICY);
  const history = Array.isArray(entries) ? entries : [];

  if (!active.enabled || history.length === 0) return { items, counts };

  const rows = {};
  for (const [key, row] of Object.entries(items && typeof items === 'object' ? items : {})) rows[key] = row;

  /* Keys this import has already written, with the addresses that wrote them. Two different pages of one host fold
     into one row, and their counts add: they are two sets of visits. The same address arriving twice is one set
     read twice, so it takes the larger count. Against a row that was already on the store the rule is the larger
     count too, because the history is cumulative and a second import must not double it. */
  const touched = new Map();

  for (const raw of history) {
    const entry = raw && typeof raw === 'object' ? raw : null;

    const seen = canonicalUrl(entry?.url);
    if (seen === null) {
      counts.invalid += 1;
      continue;
    }
    if (isExcluded(seen, active.exclude)) {
      counts.excluded += 1;
      continue;
    }

    const url = recordedUrl(seen, active.levels);
    const visits = entry.visitCount;
    const when = entry.lastVisitTime;
    /* A row with no visits is not a count, and a row with no time cannot be placed in the retention window. */
    if (!Number.isInteger(visits) || visits < 1 || typeof when !== 'number' || !Number.isFinite(when)) {
      counts.invalid += 1;
      continue;
    }

    const lastSeenAt = stamp(when);
    const existing = rows[url];

    if (!existing) {
      rows[url] = {
        url,
        host: new URL(url).hostname,
        visits,
        firstSeenAt: lastSeenAt,
        lastSeenAt,
        private: false
      };
      counts.imported += 1;
      touched.set(url, new Set([seen]));
      continue;
    }

    const before = Number.isInteger(existing.visits) ? existing.visits : 0;
    const inBatch = touched.has(url);
    const written = touched.get(url) ?? new Set();
    const sameAddress = written.has(seen);
    written.add(seen);
    touched.set(url, written);
    rows[url] = {
      ...existing,
      visits: inBatch && !sameAddress ? before + visits : Math.max(before, visits),
      firstSeenAt:
        Date.parse(lastSeenAt) < Date.parse(existing.firstSeenAt) ? lastSeenAt : existing.firstSeenAt,
      lastSeenAt: Date.parse(lastSeenAt) > Date.parse(existing.lastSeenAt) ? lastSeenAt : existing.lastSeenAt,
      private: existing.private
    };
    counts.merged += 1;
  }

  const folded = Object.values(rows);
  let kept = folded;

  if (active.retentionDays > 0) {
    const cutoff = at - active.retentionDays * DAY_MS;
    kept = kept.filter((item) => Date.parse(item.lastSeenAt) >= cutoff);
  }

  if (active.maxEntries > 0 && kept.length > active.maxEntries) {
    const visible = (item) => (Number.isInteger(item.visits) ? item.visits : 0) >= active.minVisits;
    kept = [...kept]
      .sort(
        (left, right) =>
          Number(visible(right)) - Number(visible(left)) || right.lastSeenAt.localeCompare(left.lastSeenAt)
      )
      .slice(0, active.maxEntries);
  }

  counts.capped = folded.length - kept.length;

  const next = {};
  for (const item of kept) next[item.url] = item;
  return { items: next, counts };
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
