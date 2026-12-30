/**
 * The two visit stores: the vault page's copy and the extension's log.
 *
 * Without IndexedDB (Node), both modules fall back to in-memory or injected adapters, so the record and key
 * rules are tested here without a browser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createVisitStore } from '../public/visit-store.js';
import { createIdbPersistent, createStoragePersistent } from '../extension/visit-store.js';

test('the page store keeps one record per address: times are appended, never stored twice', async () => {
  const store = createVisitStore({ indexedDB: null });
  await store.merge([
    { url: 'https://a.example/', visitedMs: 1_700_000_000_000, profileId: 'p1' },
    { url: 'https://a.example/', visitedMs: 1_700_000_001_000, profileId: 'p1' },
    { url: 'https://a.example/two', visitedMs: 1_700_000_002_000, profileId: 'p1' }
  ]);
  await store.merge([{ url: 'https://a.example/', visitedMs: 1_700_000_001_000, profileId: 'p1' }]);

  const all = await store.all();
  assert.deepEqual(all.map((visit) => [visit.url, visit.visitedMs]), [
    ['https://a.example/', 1_700_000_000_000],
    ['https://a.example/', 1_700_000_001_000],
    ['https://a.example/two', 1_700_000_002_000]
  ]);
  assert.ok(all.every((visit) => visit.profileId === 'p1'));

  await store.merge([{ url: 'https://a.example/', visitedMs: 1_700_000_000_000, profileId: 'p2' }]);
  assert.equal((await store.all()).length, 4, 'the same address on another profile is its own record');

  await store.clear();
  assert.deepEqual(await store.all(), []);
});

test('the extension log is IndexedDB when available and null in Node', () => {
  assert.equal(createIdbPersistent({ indexedDB: null }), null);
});

test('the storage adapter keeps the same key-value surface the collector takes', async () => {
  const map = new Map();
  const storage = {
    async get(key) {
      if (key === null) return Object.fromEntries(map);
      return map.has(key) ? { [key]: map.get(key) } : {};
    },
    async set(entries) {
      for (const [key, value] of Object.entries(entries)) map.set(key, value);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key);
    }
  };
  const persistent = createStoragePersistent(storage);

  await persistent.put('policy', { enabled: true });
  assert.deepEqual(await persistent.get('policy'), { enabled: true });

  await persistent.putMany({ 'v:a@1': { url: 'a', visitedMs: 1 }, 'v:b@2': { url: 'b', visitedMs: 2 } });
  assert.deepEqual(Object.keys(await persistent.all()).sort(), ['policy', 'v:a@1', 'v:b@2']);

  await persistent.removeMany(['v:a@1', 'v:b@2']);
  await persistent.remove('policy');
  assert.deepEqual(await persistent.all(), {});
});

test('earlier counted rows are kept once per address, the larger total wins, and clear wipes them', async () => {
  const store = createVisitStore({ indexedDB: null });
  await store.mergeLegacy([
    { url: 'https://a.example/', visits: 800, firstSeenAt: '2024-01-01T00:00:00.000Z', lastSeenAt: '2025-01-01T00:00:00.000Z' },
    { url: 'https://b.example/', visits: 3 },
    { url: 'https://zero.example/', visits: 0 },
    { url: 'not a url', visits: 5 }
  ]);

  let rows = await store.legacyAll();
  assert.deepEqual(rows.map((row) => [row.url, row.visits]).sort(), [
    ['https://a.example/', 800],
    ['https://b.example/', 3]
  ]);

  /* A second read of the same count — an old vault re-opened before its fields were stripped, another device's copy
     of the same total — keeps the one row and the larger number, and widens the dates. */
  await store.mergeLegacy([
    { url: 'https://a.example/', visits: 800, firstSeenAt: '2023-12-01T00:00:00.000Z', lastSeenAt: '2025-06-01T00:00:00.000Z' },
    { url: 'https://a.example/', visits: 120, firstSeenAt: '2024-06-01T00:00:00.000Z', lastSeenAt: '2024-06-01T00:00:00.000Z' }
  ]);
  rows = await store.legacyAll();
  const a = rows.find((row) => row.url === 'https://a.example/');
  assert.equal(rows.length, 2);
  assert.equal(a.visits, 800);
  assert.equal(a.firstSeenAt, '2023-12-01T00:00:00.000Z');
  assert.equal(a.lastSeenAt, '2025-06-01T00:00:00.000Z');

  /* A counted row is not a visit: folding the log stays empty and merge() does not turn it into times. */
  assert.deepEqual(await store.all(), []);

  await store.clear();
  assert.deepEqual(await store.legacyAll(), []);
});

test('earlier counts are keyed by address and source, and removing one source leaves the others', async () => {
  const store = createVisitStore({ indexedDB: null });
  await store.mergeLegacy([
    { url: 'https://a.example/', source: 'uses:one', visits: 5, firstSeenAt: '2024-01-01T00:00:00.000Z' },
    { url: 'https://a.example/', source: 'uses:two', visits: 3, lastSeenAt: '2025-01-01T00:00:00.000Z' },
    { url: 'https://a.example/', source: 'uses:one', visits: 7, lastSeenAt: '2025-06-01T00:00:00.000Z' },
    /* A row with no source is the aggregate an earlier build wrote; a non-string source is not trusted. */
    { url: 'https://a.example/', visits: 2 },
    { url: 'https://a.example/', source: 42, visits: 9 },
    { url: 'https://b.example/', source: 'ext:one', visits: 4 },
    { url: 'https://zero.example/', source: 'uses:one', visits: 0 },
    { url: 'not a url', source: 'uses:one', visits: 5 }
  ]);

  let rows = await store.legacyAll();
  const summary = rows
    .map((row) => [row.url, row.source, row.visits])
    .sort((left, right) => left.join('|').localeCompare(right.join('|')));
  assert.deepEqual(summary, [
    ['https://a.example/', 'legacy', 9],
    ['https://a.example/', 'uses:one', 7],
    ['https://a.example/', 'uses:two', 3],
    ['https://b.example/', 'ext:one', 4]
  ]);
  assert.equal(rows.find((row) => row.source === 'uses:one').lastSeenAt, '2025-06-01T00:00:00.000Z');

  /* Removing only the aggregate keeps every slot; a missing row removes nothing. */
  await store.removeLegacy([{ url: 'https://a.example/', source: 'legacy' }, { url: 'https://missing.example/', source: 'legacy' }]);
  rows = await store.legacyAll();
  assert.deepEqual(rows.map((row) => row.source).sort(), ['ext:one', 'uses:one', 'uses:two']);
  assert.equal(rows.filter((row) => row.url === 'https://a.example/').reduce((sum, row) => sum + row.visits, 0), 10);
});
