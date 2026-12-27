/**
 * The collector: one row per visit, exclusions, and the ways a visit leaves the list.
 *
 * Counting is the whole feature — one navigation to one address is one visit, with its own UTC moment — so there
 * is no dwell, no timer and nothing about which tab is in front. Nothing is folded or capped at capture.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createCollector, restoreRows } from '../extension/collector-core.js';

function memory() {
  const map = new Map();
  const puts = [];
  return {
    puts,
    async get(key) { return map.get(key); },
    async put(key, value) { puts.push(key); map.set(key, structuredClone(value)); },
    async putMany(entries) { for (const [key, value] of Object.entries(entries)) { puts.push(key); map.set(key, structuredClone(value)); } },
    async remove(key) { map.delete(key); },
    async removeMany(keys) { for (const key of keys) map.delete(key); },
    async all() { return structuredClone(Object.fromEntries(map)); },
    dump() { return Object.fromEntries(map); }
  };
}

function build({ now = 1_700_000_000_000, maxVisits } = {}) {
  let clock = now;
  const persistent = memory();
  const collector = createCollector({ persistent, now: () => clock, maxVisits });
  const advance = (ms) => { clock += ms; };
  const enable = (patch = {}) => collector.setPolicy({ enabled: true, ...patch });
  return { collector, persistent, enable, advance };
}

test('collection is off until a policy says otherwise', async () => {
  const { collector } = build();
  assert.equal(await collector.capture('https://a.example/x'), 'off');
  assert.deepEqual((await collector.list()).items, []);
  assert.equal((await collector.list()).visits.length, 0);
});

test('a loopback vault is skipped on whatever port it runs', async () => {
  const collector = createCollector({
    persistent: memory(),
    skipOrigins: ['http://127.0.0.1'],
    skipHosts: ['http://127.0.0.1']
  });
  await collector.setPolicy({ enabled: true });
  assert.equal(await collector.capture('http://127.0.0.1:8787/'), 'skipped');
});

test('every visit is its own row with the full address and the UTC moment', async () => {
  const { collector, enable, advance } = build();
  await enable();
  assert.equal(await collector.capture('https://a.example/deep/page?q=1'), 'captured');
  advance(1000);
  assert.equal(await collector.capture('https://a.example/deep/page?q=1'), 'captured');

  const { visits, items, seq } = await collector.list();
  assert.equal(seq, 2);
  assert.equal(visits.length, 2);
  assert.equal(visits[0].url, 'https://a.example/deep/page?q=1');
  assert.equal(visits[0].visitedMs, 1_700_000_000_000);
  assert.equal(visits[1].visitedMs, 1_700_000_001_000);
  assert.equal(visits[0].source, 'capture');
  assert.equal(items.length, 1);
  assert.equal(items[0].visits, 2);
});

test('no site rule folds a page into its host: the page is kept as visited', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://www.youtube.com/watch?v=a');
  await collector.capture('https://github.com/owner/repo/pull/7');
  const { visits } = await collector.list();
  assert.deepEqual(visits.map((visit) => visit.url), [
    'https://www.youtube.com/watch?v=a',
    'https://github.com/owner/repo/pull/7'
  ]);
});

test('one capture writes one visit row, not the whole log', async () => {
  const { collector, persistent, enable } = build();
  await enable();
  await collector.capture('https://a.example/one');
  persistent.puts.length = 0;
  await collector.capture('https://a.example/two');
  const visitKeys = persistent.puts.filter((key) => key.startsWith('v:'));
  assert.equal(visitKeys.length, 1, 'one new visit key');
});

test('a fragment is the same document: one URL, two visits', async () => {
  const { collector, enable, advance } = build();
  await enable();
  await collector.capture('https://a.example/doc#one');
  advance(500);
  await collector.capture('https://a.example/doc#two');
  const { visits } = await collector.list();
  assert.equal(visits.length, 2);
  assert.deepEqual(visits.map((visit) => visit.url), ['https://a.example/doc', 'https://a.example/doc']);
});

test('a private window is refused and nothing is written', async () => {
  const { collector, enable } = build();
  await enable();
  assert.equal(await collector.capture('https://a.example/x', { incognito: true }), 'incognito');
  assert.equal((await collector.list()).visits.length, 0);
});

test('a private window is recorded when the policy allows it, and marked', async () => {
  const { collector, enable } = build();
  await enable({ includeIncognito: true });
  assert.equal(await collector.capture('https://a.example/x', { incognito: true }), 'captured');
  const { visits } = await collector.list();
  assert.equal(visits[0].private, true);
});

test('a pause stops new visits and ends by itself', async () => {
  const { collector, enable, advance } = build();
  await enable();
  await collector.setPolicy({ pausedUntil: 1_700_000_030_000 });
  assert.equal(await collector.capture('https://a.example/x'), 'paused');
  advance(60_000);
  assert.equal(await collector.capture('https://a.example/x'), 'captured');
});

test('an excluded site is refused, and an exclusion sweeps the visits already held', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://bank.example/one');
  await collector.capture('https://other.example/two');
  await collector.setPolicy({ exclude: [{ scope: 'site', value: 'bank.example' }] });
  assert.equal(await collector.capture('https://secure.bank.example/x'), 'excluded');
  const { visits } = await collector.list();
  assert.deepEqual(visits.map((visit) => visit.url), ['https://other.example/two']);
});

test('an exclusion with keepRows stops new visits and keeps what was there', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://bank.example/one');
  await collector.exclude([{ scope: 'site', value: 'bank.example' }], { keep: true });
  assert.equal(await collector.capture('https://bank.example/two'), 'excluded');
  assert.equal((await collector.list()).visits.length, 1);
});

test('legacy rows are kept once, marked legacy, and never expanded into visits', async () => {
  const persistent = memory();
  await persistent.put('u:https://old.example/', {
    url: 'https://old.example/',
    host: 'old.example',
    visits: 12,
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-02-01T00:00:00.000Z',
    private: false
  });
  const collector = createCollector({ persistent });
  await collector.setPolicy({ enabled: true });
  const { visits, items } = await collector.list();
  assert.equal(visits.length, 0, 'no fabricated visits');
  const legacy = items.find((item) => item.url === 'https://old.example/');
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.visits, 12);
});

test('a list kept in the old single object is split into rows and the old key is dropped', async () => {
  const persistent = memory();
  await persistent.put('items', {
    'https://a.example/': { url: 'https://a.example/', host: 'a.example', visits: 3, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-02T00:00:00.000Z', private: false }
  });
  const collector = createCollector({ persistent });
  await collector.setPolicy({ enabled: true });
  const { items } = await collector.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].legacy, true);
  assert.equal((await persistent.all()).items, undefined, 'the old map is gone');
});

test('the snapshot carries only the visits newer than since, and resets when since is past the head', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://a.example/1');
  await collector.capture('https://a.example/2');
  const all = await collector.snapshot({});
  assert.equal(all.visits.length, 2);
  assert.equal(all.seq, 2);

  const newer = await collector.snapshot({ since: 1 });
  assert.equal(newer.visits.length, 1);
  assert.equal(newer.visits[0].seq, 2);

  const stale = await collector.snapshot({ since: 10 });
  assert.equal(stale.reset, true);
  assert.equal(stale.visits.length, 2, 'a reset sends everything again');
});

test('promotion is idempotent and keeps the row', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://a.example/one');
  assert.equal(await collector.promote(['https://a.example/one']), 1);
  assert.equal(await collector.promote(['https://a.example/one']), 0);
  const { items } = await collector.list();
  assert.equal(items[0].promotedVisits, 1);
  assert.equal(items[0].visits, 1, 'the row stays and keeps counting');
});

test('forget removes every visit to an address, and leaves the others', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://a.example/one');
  await collector.capture('https://a.example/two');
  await collector.capture('https://b.example/one');
  assert.equal(await collector.forget(['https://a.example/one', 'https://a.example/two']), 2);
  const { visits } = await collector.list();
  assert.deepEqual(visits.map((visit) => visit.url), ['https://b.example/one']);
});

test('clearing forgets the visits and keeps collecting', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://a.example/one');
  await collector.clear();
  assert.equal((await collector.list()).visits.length, 0);
  assert.equal(await collector.capture('https://a.example/two'), 'captured');
  assert.equal((await collector.list()).visits.length, 1);
});

test('ack removes exactly the named visits and reports how many went', async () => {
  const { collector, enable } = build();
  await enable();
  for (const name of ['a', 'b', 'c']) await collector.capture(`https://${name}.example/`);
  assert.deepEqual(await collector.ack([1, 3, 3]), { removed: 2 });
  assert.deepEqual((await collector.list()).visits.map((visit) => visit.url), ['https://b.example/']);
});

test('ack leaves legacy rows, policy and promotion marks alone', async () => {
  const persistent = memory();
  await persistent.put('u:https://old.example/', {
    url: 'https://old.example/',
    host: 'old.example',
    visits: 4,
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-02-01T00:00:00.000Z',
    private: false
  });
  const collector = createCollector({ persistent });
  await collector.setPolicy({ enabled: true, includeIncognito: true });
  await collector.capture('https://a.example/one');
  await collector.capture('https://b.example/two');
  await collector.promote(['https://b.example/two']);

  assert.deepEqual(await collector.ack([1]), { removed: 1 });
  const { items, policy } = await collector.list();
  assert.deepEqual(items.map((item) => [item.url, item.legacy === true, item.promotedAt !== undefined]), [
    ['https://b.example/two', false, true],
    ['https://old.example/', true, false]
  ]);
  assert.equal(policy.enabled, true);
  assert.equal(policy.includeIncognito, true);
  assert.ok((await persistent.all())['u:https://old.example/']);
  assert.ok((await persistent.all()).promoted['https://b.example/two']);
});

test('ack with unknown or non-integer sequences changes nothing', async () => {
  const { collector, enable } = build();
  await enable();
  await collector.capture('https://a.example/one');
  await collector.importVisits([{ url: 'https://b.example/x', visitedMs: 1_700_000_000_000, visitId: 7 }]);
  assert.deepEqual(await collector.ack([99, '1', 1.5, null, undefined]), { removed: 0 });
  assert.equal((await collector.list()).visits.length, 2);
  assert.ok((await collector.list()).visits.find((visit) => visit.visitId === '7'));
  assert.ok((await collector.list()).visits.find((visit) => visit.visitId === undefined));
});

test('imported visits are appended once per browser visit id', async () => {
  const { collector, enable } = build();
  await enable();
  const first = await collector.importVisits([
    { url: 'https://a.example/x', visitedMs: 1_700_000_000_000, visitId: 11 },
    { url: 'https://a.example/x', visitedMs: 1_700_000_500_000, visitId: 12 }
  ]);
  assert.deepEqual(first.counts, { imported: 2, duplicate: 0, excluded: 0, invalid: 0 });

  const again = await collector.importVisits([
    { url: 'https://a.example/x', visitedMs: 1_700_000_000_000, visitId: 11 },
    { url: 'https://a.example/x', visitedMs: 1_700_000_900_000, visitId: 13 }
  ]);
  assert.deepEqual(again.counts, { imported: 1, duplicate: 1, excluded: 0, invalid: 0 });
  const { visits } = await collector.list();
  assert.equal(visits.length, 3);
  assert.equal(visits.filter((visit) => visit.source === 'import').length, 3);
});

test('an imported visit is subject to the same exclusions and refusals as a live one', async () => {
  const { collector, enable } = build();
  await enable({ exclude: [{ scope: 'site', value: 'bank.example' }] });
  const { counts } = await collector.importVisits([
    { url: 'https://bank.example/x', visitedMs: 1_700_000_000_000, visitId: 1 },
    { url: 'chrome://settings', visitedMs: 1_700_000_000_000, visitId: 2 },
    { url: 'https://a.example/x', visitedMs: Number.NaN, visitId: 3 },
    { url: 'https://a.example/x', visitedMs: 1_700_000_000_000, visitId: 4 }
  ]);
  assert.deepEqual(counts, { imported: 1, duplicate: 0, excluded: 1, invalid: 2 });
});

test('an import with the policy off writes nothing', async () => {
  const { collector } = build();
  const { counts } = await collector.importVisits([{ url: 'https://a.example/x', visitedMs: 1_700_000_000_000, visitId: 1 }]);
  assert.equal(counts.imported, 0);
  assert.equal((await collector.list()).visits.length, 0);
});

const DAY = 86_400_000;

test('tidy drops visits older than the retention window and keeps the newer ones', async () => {
  const { collector, enable, advance } = build();
  await enable();
  await collector.capture('https://old.example/');
  advance(200 * DAY);
  await collector.capture('https://mid.example/');
  advance(200 * DAY);
  await collector.tidy();
  assert.deepEqual((await collector.list()).visits.map((visit) => visit.url), ['https://mid.example/']);
});

test('retentionDays 0 keeps visits until they are cleared', async () => {
  const { collector, enable, advance } = build();
  await enable({ retentionDays: 0 });
  await collector.capture('https://old.example/');
  advance(400 * DAY);
  await collector.tidy();
  assert.equal((await collector.list()).visits.length, 1);
});

test('tidy drops the oldest visits once the row cap is reached', async () => {
  const { collector, enable, advance } = build({ maxVisits: 3 });
  await enable();
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    await collector.capture(`https://${name}.example/`);
    advance(1000);
  }
  await collector.tidy();
  assert.deepEqual(
    (await collector.list()).visits.map((visit) => visit.url),
    ['https://c.example/', 'https://d.example/', 'https://e.example/']
  );
});

test('tidy drops a legacy row whose last sighting is past the retention window', async () => {
  const persistent = memory();
  const now = Date.parse('2026-12-27T00:00:00.000Z');
  await persistent.put('u:https://old.example/', {
    url: 'https://old.example/',
    host: 'old.example',
    visits: 4,
    firstSeenAt: '2025-01-01T00:00:00.000Z',
    lastSeenAt: '2025-06-01T00:00:00.000Z',
    private: false
  });
  await persistent.put('u:https://fresh.example/', {
    url: 'https://fresh.example/',
    host: 'fresh.example',
    visits: 2,
    firstSeenAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-20T00:00:00.000Z',
    private: false
  });
  const collector = createCollector({ persistent, now: () => now });
  await collector.setPolicy({ enabled: true });
  await collector.tidy();
  assert.deepEqual((await collector.list()).items.map((item) => item.url), ['https://fresh.example/']);
});

test('a backup carries every visit, and restore puts the list back as it was', async () => {
  const source = build();
  await source.enable();
  await source.collector.capture('https://a.example/');
  source.advance(1000);
  await source.collector.capture('https://b.example/');
  source.advance(1000);
  await source.collector.capture('https://b.example/');
  source.advance(1000);
  await source.collector.capture('https://b.example/');

  const backup = await source.collector.backup();
  assert.deepEqual(
    backup.map((item) => item.url),
    ['https://a.example/', 'https://b.example/', 'https://b.example/', 'https://b.example/'],
    'the backup keeps every visit, sorted by address'
  );

  const target = build();
  const { counts } = await target.collector.restore(backup);
  assert.deepEqual(counts, { added: 4, merged: 0, skipped: 0 });
  assert.deepEqual(await target.collector.backup(), backup);

  const again = await target.collector.restore(backup);
  assert.deepEqual(again.counts, { added: 0, merged: 0, skipped: 4 });
  assert.deepEqual(await target.collector.backup(), backup, 'a second import does not double a visit');
});

test('restore keeps each address with its dates, private flag and promotion', async () => {
  const rows = [
    {
      url: 'https://p.example/path',
      host: 'p.example',
      visits: 5,
      firstSeenAt: '2025-01-01T00:00:00.000Z',
      lastSeenAt: '2025-06-01T00:00:00.000Z',
      private: true,
      promotedAt: '2025-03-01T00:00:00.000Z',
      promotedVisits: 2
    }
  ];
  const { collector } = build();
  assert.deepEqual((await collector.restore(rows)).counts, { added: 1, merged: 0, skipped: 0 });
  assert.deepEqual(await collector.backup(), rows);
});

test('restore skips a malformed row and keeps the rest', async () => {
  const { collector } = build();
  const { counts } = await collector.restore([
    { url: 'javascript:alert(1)', visits: 1, firstSeenAt: '2025-01-01T00:00:00.000Z', lastSeenAt: '2025-01-01T00:00:00.000Z' },
    { url: 'https://zero.example/', visits: 0, firstSeenAt: '2025-01-01T00:00:00.000Z', lastSeenAt: '2025-01-01T00:00:00.000Z' },
    { url: 'https://date.example/', visits: 2, firstSeenAt: 'not a time', lastSeenAt: '2025-01-01T00:00:00.000Z' },
    { url: 'https://ok.example/', visits: 2, firstSeenAt: '2025-01-01T00:00:00.000Z', lastSeenAt: '2025-01-02T00:00:00.000Z' }
  ]);
  assert.deepEqual(counts, { added: 1, merged: 0, skipped: 3 });
  assert.deepEqual((await collector.backup()).map((row) => row.url), ['https://ok.example/']);
});

test('restoring over a row keeps the larger count and the wider date range', () => {
  const { items, counts } = restoreRows({
    items: {
      'https://a.example/': {
        url: 'https://a.example/',
        host: 'a.example',
        visits: 7,
        firstSeenAt: '2025-02-01T00:00:00.000Z',
        lastSeenAt: '2025-03-01T00:00:00.000Z',
        private: false
      }
    },
    entries: [
      {
        url: 'https://a.example/',
        visits: 4,
        firstSeenAt: '2025-01-01T00:00:00.000Z',
        lastSeenAt: '2025-04-01T00:00:00.000Z',
        private: true
      }
    ]
  });
  assert.deepEqual(counts, { added: 0, merged: 1, skipped: 0 });
  assert.deepEqual(items['https://a.example/'], {
    url: 'https://a.example/',
    host: 'a.example',
    visits: 7,
    firstSeenAt: '2025-01-01T00:00:00.000Z',
    lastSeenAt: '2025-04-01T00:00:00.000Z',
    private: true
  });
});
