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
