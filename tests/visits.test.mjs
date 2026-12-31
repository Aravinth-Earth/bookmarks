/**
 * Visits: one row per navigation, every grouping computed on read.
 *
 * A visit is appended once and never rewritten. The fixtures here are fixed UTC moments, so a
 * bucket label is compared against the local calendar the test machine runs in, not a hard-coded
 * timezone.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import * as visitsModule from '../public/visits.js';
import {
  combineLegacyRows,
  DEFAULT_LEVEL,
  LEVELS,
  ORDERS,
  foldVisits,
  inRange,
  legacyTotal,
  summariseVisits,
  timeBuckets,
  visitRecord
} from '../public/visits.js';

const at = (iso) => Date.parse(iso);

const visits = [
  { id: 'v1', url: 'https://pikto.app/', visitedMs: at('2026-12-01T08:00:00Z'), profileId: 'p1', source: 'capture', private: false },
  { id: 'v2', url: 'https://pikto.app/pricing', visitedMs: at('2026-12-01T09:00:00Z'), profileId: 'p1', source: 'capture', private: false },
  { id: 'v3', url: 'https://pikto.app/pricing', visitedMs: at('2026-12-02T09:00:00Z'), profileId: 'p2', source: 'import', private: false },
  { id: 'v4', url: 'https://cdn.pikto.app/assets', visitedMs: at('2026-12-02T10:00:00Z'), profileId: 'p1', source: 'capture', private: false },
  { id: 'v5', url: 'https://kaviya.in/shop', visitedMs: at('2026-12-03T11:00:00Z'), profileId: 'p1', source: 'capture', private: true }
].map(visitRecord);

test('a visit row is canonicalised and carries UTC milliseconds, profile and source', () => {
  const row = visitRecord({ id: 'a', url: 'https://Example.com./x#frag', visitedMs: 1_700_000_000_000, profileId: 'p1', source: 'import' });
  assert.equal(row.url, 'https://example.com/x#frag');
  assert.equal(row.host, 'example.com');
  assert.equal(row.visitedMs, 1_700_000_000_000);
  assert.equal(row.profileId, 'p1');
  assert.equal(row.source, 'import');
  assert.equal(row.private, false);
});

test('a row with no id, no URL or no finite time is refused, not guessed', () => {
  assert.equal(visitRecord({ url: 'https://a.example/', visitedMs: 1 }), null);
  assert.equal(visitRecord({ id: 'a', url: 'not a url', visitedMs: 1 }), null);
  assert.equal(visitRecord({ id: 'a', url: 'https://a.example/', visitedMs: Number.NaN }), null);
  assert.equal(visitRecord({ id: 'a', url: 'https://a.example/', visitedMs: -1 }), null);
  assert.equal(visitRecord(null), null);
});

test('the default level is the domain, and every level sums to the same total', () => {
  assert.equal(DEFAULT_LEVEL, 'domains');
  assert.deepEqual([...LEVELS], ['domains', 'hosts', 'addresses']);
  for (const level of LEVELS) {
    const total = foldVisits(visits, { level }).reduce((sum, row) => sum + row.visits, 0);
    assert.equal(total, visits.length);
  }
});

test('domain rows sum their subdomains, and host rows keep each host apart', () => {
  const domains = foldVisits(visits, { level: 'domains', order: 'visits' });
  assert.equal(domains[0].key, 'pikto.app');
  assert.equal(domains[0].visits, 4);
  assert.equal(domains[0].kind, 'site');

  const hosts = foldVisits(visits, { level: 'hosts', order: 'name' });
  assert.deepEqual(hosts.map((row) => row.key), ['cdn.pikto.app', 'kaviya.in', 'pikto.app']);
  assert.equal(hosts.find((row) => row.key === 'cdn.pikto.app').parent, 'pikto.app');
});

test('address rows keep the full URL and label it the way the browser shows it', () => {
  const rows = foldVisits(visits, { level: 'addresses', order: 'visits' });
  assert.equal(rows[0].key, 'https://pikto.app/pricing');
  assert.equal(rows[0].visits, 2);
  assert.equal(rows[0].label, 'pikto.app/pricing');
  assert.equal(rows[0].parent, 'pikto.app');
});

test('a count is rows in the unit and nothing else: one URL visited twice is two visits', () => {
  const one = foldVisits(visits, { level: 'addresses', order: 'visits' }).find((row) => row.key === 'https://pikto.app/pricing');
  assert.equal(one.visits, 2);
  assert.equal(one.firstVisitedMs, at('2026-12-01T09:00:00Z'));
  assert.equal(one.lastVisitedMs, at('2026-12-02T09:00:00Z'));
});

test('a range filters on the UTC moment, and a profile filters on the stored id', () => {
  const oneDay = inRange(visits, { from: at('2026-12-02T00:00:00Z'), to: at('2026-12-02T23:59:59Z') });
  assert.equal(oneDay.length, 2);
  assert.equal(inRange(visits, { profileId: 'p2' }).length, 1);
  assert.equal(foldVisits(visits, { level: 'domains', profileId: 'p2' })[0].visits, 1);
});

test('hour and day buckets are ordered oldest first and count the same visits', () => {
  const days = timeBuckets(visits, { by: 'day' });
  assert.equal(days.length, 3);
  assert.deepEqual(days.map((bucket) => bucket.visits), [2, 2, 1]);
  assert.ok(days[0].key < days[1].key);
  const hours = timeBuckets(visits, { by: 'hour' });
  assert.equal(hours.reduce((sum, bucket) => sum + bucket.visits, 0), visits.length);
});

test('the summary counts addresses, hosts, sites and profiles from the same rows', () => {
  const summary = summariseVisits(visits);
  assert.equal(summary.total, 5);
  assert.equal(summary.addresses, 4);
  assert.equal(summary.hosts, 3);
  assert.equal(summary.sites, 2);
  assert.equal(summary.profiles, 2);
  assert.equal(summary.firstMs, at('2026-12-01T08:00:00Z'));
  assert.equal(summary.lastMs, at('2026-12-03T11:00:00Z'));
  assert.deepEqual(summariseVisits([]), { total: 0, addresses: 0, hosts: 0, sites: 0, profiles: 0, firstMs: null, lastMs: null });
});

test('legacy rows are one marked total, never split into visits or put in a time bucket', () => {
  const legacy = legacyTotal([
    { url: 'https://pikto.app/', visits: 37, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-11-09T10:00:00.000Z' },
    { url: 'https://kaviya.in/shop', visits: 21, firstSeenAt: '2026-10-05T00:00:00.000Z', lastSeenAt: '2026-11-01T00:00:00.000Z' },
    { url: 'https://zero.example/', visits: 0 }
  ]);
  assert.equal(legacy.visits, 58);
  assert.equal(legacy.addresses, 2);
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.firstMs, at('2026-10-01T00:00:00Z'));
  assert.equal(legacy.lastMs, at('2026-11-09T10:00:00Z'));

  const mixed = [...visits, { url: 'https://pikto.app/', visits: 37, legacy: true }];
  assert.equal(foldVisits(mixed, { level: 'domains' }).find((row) => row.key === 'pikto.app').visits, 4);
  assert.equal(inRange(mixed).length, visits.length);
});

test('orders are visits, recent and name', () => {
  assert.deepEqual([...ORDERS], ['visits', 'recent', 'name']);
  const recent = foldVisits(visits, { level: 'domains', order: 'recent' });
  assert.equal(recent[0].key, 'kaviya.in');
  const named = foldVisits(visits, { level: 'domains', order: 'name' });
  assert.deepEqual(named.map((row) => row.key), ['kaviya.in', 'pikto.app']);
});

test('the pages fold nests site → host → page, with the counts the visits give', () => {
  const { displayRows } = visitsModule;
  const rows = displayRows(visits, { mode: 'pages' });
  assert.deepEqual(
    rows.map((row) => [row.kind, row.key, row.depth, row.visits, row.isParent]),
    [
      ['site', 'pikto.app', 0, 4, true],
      ['host', 'pikto.app', 1, 3, true],
      ['address', 'https://pikto.app/pricing', 2, 2, false],
      ['address', 'https://pikto.app/', 2, 1, false],
      ['host', 'cdn.pikto.app', 1, 1, true],
      ['address', 'https://cdn.pikto.app/assets', 2, 1, false],
      ['site', 'kaviya.in', 0, 1, true],
      ['host', 'kaviya.in', 1, 1, true],
      ['address', 'https://kaviya.in/shop', 2, 1, false]
    ]
  );
  assert.equal(rows[0].url, 'https://pikto.app/');
  assert.equal(rows[2].label, 'pikto.app/pricing');
  assert.equal(typeof rows[0].lastSeenAt, 'string');
});

test('the three fold levels each hold every visit at their own grain', () => {
  const { displayRows } = visitsModule;
  const domains = displayRows(visits, { mode: 'domains' });
  assert.deepEqual(domains.map((row) => row.kind), ['site', 'site']);
  assert.equal(domains.reduce((sum, row) => sum + row.visits, 0), visits.length);

  const hosts = displayRows(visits, { mode: 'hosts' });
  assert.deepEqual(hosts.map((row) => [row.kind, row.depth]), [
    ['site', 0],
    ['host', 1],
    ['host', 1],
    ['site', 0],
    ['host', 1]
  ]);
  assert.equal(hosts.filter((row) => row.depth === 0).reduce((sum, row) => sum + row.visits, 0), visits.length);

  const pages = displayRows(visits, { mode: 'pages' });
  assert.equal(pages.filter((row) => row.depth === 0).reduce((sum, row) => sum + row.visits, 0), visits.length);
  assert.ok(pages.some((row) => row.kind === 'address'));
});

test('older rollup names still draw the pages level', () => {
  const { displayRows } = visitsModule;
  assert.deepEqual(displayRows(visits, { mode: 'grouped' }), displayRows(visits, { mode: 'pages' }));
  assert.deepEqual(displayRows(visits, { mode: 'addresses' }), displayRows(visits, { mode: 'pages' }));
});

test('held addresses and the search box are view filters', () => {
  const { displayRows } = visitsModule;
  assert.equal(displayRows(visits, { mode: 'pages', held: ['https://pikto.app/pricing'] }).filter((row) => row.depth === 0).reduce((sum, row) => sum + row.visits, 0), 3);
  assert.equal(displayRows(visits, { mode: 'domains', query: 'kaviya' }).length, 1);
  assert.deepEqual(displayRows(visits, { mode: 'pages', query: 'nothing-matches' }), []);
});

test('the insights range is a UTC floor, and all time has none', () => {
  const { RANGES, rangeStart } = visitsModule;
  assert.deepEqual([...RANGES], ['7', '30', '90', '365', 'all']);
  const now = at('2026-12-20T12:00:00Z');
  assert.equal(rangeStart('7', now), now - 7 * 86_400_000);
  assert.equal(rangeStart('30', now), now - 30 * 86_400_000);
  assert.equal(rangeStart('all', now), null);
  assert.equal(rangeStart('nonsense', now), null);
});

test('the hour and weekday histograms keep a fixed axis and count the same visits', () => {
  const { histogram } = visitsModule;
  const hours = histogram(visits, { by: 'hour' });
  assert.equal(hours.length, 24);
  assert.equal(hours.reduce((sum, entry) => sum + entry.visits, 0), visits.length);
  assert.equal(hours.reduce((sum, entry) => sum + entry.visits, 0), 5);

  const weekdays = histogram(visits, { by: 'weekday' });
  assert.equal(weekdays.length, 7);
  assert.deepEqual(weekdays.map((entry) => entry.key), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
  assert.equal(weekdays.reduce((sum, entry) => sum + entry.visits, 0), visits.length);
  const active = weekdays.find((entry) => entry.index === new Date(at('2026-12-01T08:00:00Z')).getDay());
  assert.ok(active.visits >= 1);
});

test('the site-by-time-of-day matrix has the top sites and their four day parts', () => {
  const { siteTimeMatrix } = visitsModule;
  const matrix = siteTimeMatrix(visits, { limit: 5 });
  assert.equal(matrix.length, 2);
  assert.equal(matrix[0].site, 'pikto.app');
  assert.equal(matrix[0].total, 4);
  const parts = matrix[0].parts;
  assert.equal(Object.keys(parts).length, 4);
  assert.equal(Object.values(parts).reduce((sum, count) => sum + count, 0), 4);
  assert.equal(matrix[1].site, 'kaviya.in');
  assert.equal(siteTimeMatrix(visits, { limit: 1 }).length, 1);
});

test('earlier-count slots add across devices and never add an aggregate on top of its own slots', () => {
  const rows = combineLegacyRows(
    [
      { url: 'https://mix.example/', source: 'uses:one', visits: 5 },
      { url: 'https://mix.example/', source: 'uses:two', visits: 3 },
      { url: 'https://mix.example/', source: 'click', visits: 2 },
      { url: 'https://mix.example/', source: 'ext:one', visits: 4 },
      { url: 'https://mix.example/', source: 'ext:two', visits: 1 }
    ],
    [{ url: 'https://mix.example/', visits: 6 }, { url: 'https://mix.example/', visits: 2 }],
    'ext:here'
  );
  const total = legacyTotal(rows);
  assert.equal(total.visits, 10 + 4 + 1 + 6, 'doc slots sum, extension rows add, and the unsourced fallback is one source at max');
  assert.equal(total.addresses, 1, 'one address per URL even with several source rows');

  /* An aggregate from before sources existed covers the slots it was made from: the larger of the two wins. */
  const aggregateWithSlots = combineLegacyRows([
    { url: 'https://old.example/', source: 'legacy', visits: 802 },
    { url: 'https://old.example/', source: 'uses:one', visits: 500 },
    { url: 'https://old.example/', source: 'uses:two', visits: 300 },
    { url: 'https://old.example/', source: 'click', visits: 2 }
  ]);
  assert.equal(legacyTotal(aggregateWithSlots).visits, 802, 'the aggregate is not added on top of the slots it covers');

  const newerSlots = combineLegacyRows([
    { url: 'https://old.example/', source: 'legacy', visits: 802 },
    { url: 'https://old.example/', source: 'uses:one', visits: 805 }
  ]);
  assert.equal(legacyTotal(newerSlots).visits, 805, 'newer slots raise the total, and a smaller aggregate never lowers it');

  /* An extension row for the same address is a separate device's count and adds to the document's total. */
  const withExtension = combineLegacyRows(
    [{ url: 'https://old.example/', source: 'legacy', visits: 802 }],
    [{ url: 'https://old.example/', visits: 5 }],
    'ext:here'
  );
  assert.equal(legacyTotal(withExtension).visits, 807);
  assert.equal(legacyTotal(combineLegacyRows([{ url: 'javascript:alert(1)', source: 'click', visits: 4 }], [], 'ext:here')).visits, 0);
});
