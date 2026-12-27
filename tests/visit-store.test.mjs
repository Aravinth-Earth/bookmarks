/**
 * The two visit stores: the vault page's copy and the extension's log.
 *
 * Without IndexedDB (Node), both modules fall back to in-memory or injected adapters, so the append and cursor
 * rules are tested here without a browser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createVisitStore } from '../public/visit-store.js';
import { createIdbPersistent, createStoragePersistent } from '../extension/visit-store.js';

test('the page store appends visits once and reports the last sequence', async () => {
  const store = createVisitStore({ indexedDB: null });
  assert.equal(await store.lastSeq(), 0);

  await store.append([
    { seq: 1, url: 'https://a.example/', visitedMs: 1_700_000_000_000 },
    { seq: 2, url: 'https://a.example/two', visitedMs: 1_700_000_001_000 }
  ]);
  await store.append([{ seq: 2, url: 'https://a.example/two', visitedMs: 1_700_000_001_000 }]);

  assert.equal(await store.lastSeq(), 2);
  const all = await store.all();
  assert.deepEqual(all.map((visit) => visit.seq), [1, 2]);

  await store.clear();
  assert.equal(await store.lastSeq(), 0);
  assert.deepEqual(await store.all(), []);
});

test('a visit the page made itself is kept beside the extension rows, keyed by its own id', async () => {
  const store = createVisitStore({ indexedDB: null });
  await store.append([{ seq: 1, url: 'https://a.example/', visitedMs: 1_700_000_000_000 }]);
  await store.appendLocal({ id: 'v-one', url: 'https://b.example/', visitedMs: 1_700_000_005_000, source: 'manual' });
  await store.appendLocal({ id: 'v-one', url: 'https://b.example/', visitedMs: 1_700_000_005_000, source: 'manual' });

  assert.equal(await store.lastSeq(), 1, 'a page visit is not an extension sequence');
  assert.deepEqual((await store.localAll()).map((visit) => visit.id), ['v-one']);
  assert.deepEqual((await store.all()).map((visit) => visit.seq), [1]);

  await store.clear();
  assert.deepEqual((await store.localAll()).map((visit) => visit.id), ['v-one'], 'a reset from the extension leaves page visits');
  await store.clearLocal();
  assert.deepEqual(await store.localAll(), []);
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

  await persistent.putMany({ 'v:1': { seq: 1 }, 'v:2': { seq: 2 } });
  assert.deepEqual(Object.keys(await persistent.all()).sort(), ['policy', 'v:1', 'v:2']);

  await persistent.removeMany(['v:1', 'v:2']);
  await persistent.remove('policy');
  assert.deepEqual(await persistent.all(), {});
});
