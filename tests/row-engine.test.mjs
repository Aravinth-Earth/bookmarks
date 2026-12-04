/**
 * The page's row engine: capture a document as rows, merge another device's rows, rebuild the
 * document. The keys are fixed so a failure names the same ciphertext every run.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createRowStore, memoryRowAdapter } from '../public/row-store.js';
import { createRowEngine, documentFromRecords } from '../public/row-engine.js';
import { ROW_KINDS, makeCountRow, openRow } from '../public/records.js';

const T1 = Date.UTC(2026, 0, 1, 10, 0, 0);
const T2 = Date.UTC(2026, 0, 1, 11, 0, 0);
const iso = (moment) => new Date(moment).toISOString();

const vaultKey = await crypto.subtle.importKey(
  'raw',
  new Uint8Array(32).fill(0x31),
  'AES-GCM',
  false,
  ['encrypt', 'decrypt']
);
const hmacKey = await crypto.subtle.importKey(
  'raw',
  new Uint8Array(32).fill(0x32),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);

function bookmark(overrides = {}) {
  return {
    id: 'bm-1',
    url: 'https://example.com/a',
    hostname: 'example.com',
    origin: 'https://example.com',
    name: 'Example',
    search: '',
    clickCount: 2,
    uses: { devA: 3 },
    pinned: false,
    hideLabel: false,
    icon: null,
    color: null,
    createdAt: iso(T1),
    updatedAt: iso(T1),
    lastClickedAt: iso(T1),
    ...overrides
  };
}

function document(overrides = {}) {
  return {
    schema: 1,
    bookmarks: [bookmark()],
    tombstones: [],
    activity: [],
    prefs: { iconOnly: false },
    ...overrides
  };
}

function engineFor(device = 'devA', clock = () => T1) {
  const store = createRowStore(memoryRowAdapter());
  return {
    store,
    engine: createRowEngine({ vault: store, vaultKey, hmacKey, device, now: clock })
  };
}

async function payloadOf(row) {
  return openRow({ vaultKey, hmacKey, row });
}

test('the row store queues, acknowledges, stores the sequence and clears', async () => {
  const store = createRowStore(memoryRowAdapter());

  await store.queue({ key: 'k', kind: 'count' });
  assert.equal(await store.pendingCount(), 1);
  assert.equal((await store.pendingRows())[0].key, 'k');

  await store.ack(['k']);
  assert.equal(await store.pendingCount(), 0);

  await store.setSeq(7);
  assert.equal(await store.seq(), 7);

  await store.putRow({ key: 'r', kind: 'bookmark' });
  assert.equal((await store.allRows()).length, 1);

  await store.clear();
  assert.equal(await store.seq(), 0);
  assert.deepEqual(await store.allRows(), []);
  assert.deepEqual(await store.pendingRows(), []);
});

test('a first capture writes the bookmark, its cell, the device and the preferences', async () => {
  const { engine } = engineFor();
  const queued = await engine.capture(document());

  assert.equal(queued.length, 4);
  assert.deepEqual(
    queued.map((row) => row.kind).sort(),
    [ROW_KINDS.bookmark, ROW_KINDS.count, ROW_KINDS.device, ROW_KINDS.meta].sort()
  );
  assert.equal(await engine.pendingCount(), 4);

  const count = queued.find((row) => row.kind === ROW_KINDS.count);
  assert.equal((await payloadOf(count)).n, 5, 'click count and the device slot add up');
  assert.equal((await payloadOf(count)).device, 'devA');
});

test('capturing the same document again writes nothing', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const again = await engine.capture(document());
  assert.deepEqual(again, []);
  assert.equal(await engine.pendingCount(), 4);
});

test('a click writes one count cell and leaves the bookmark row alone', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const clicked = document();
  clicked.bookmarks[0].clickCount += 1;
  clicked.bookmarks[0].updatedAt = iso(T2);
  clicked.bookmarks[0].lastClickedAt = iso(T2);

  const queued = await engine.capture(clicked);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, ROW_KINDS.count);
  assert.equal((await payloadOf(queued[0])).n, 6);
  assert.equal((await payloadOf(queued[0])).at, iso(T2));
});

test('a rename writes one bookmark row, not a count', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const renamed = document();
  renamed.bookmarks[0].name = 'Renamed';
  renamed.bookmarks[0].updatedAt = iso(T2);

  const queued = await engine.capture(renamed);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, ROW_KINDS.bookmark);
  assert.equal((await payloadOf(queued[0])).name, 'Renamed');
});

test('a new bookmark writes its row and no zero count cell', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const added = document();
  added.bookmarks.push(
    bookmark({
      id: 'bm-2',
      url: 'https://example.com/b',
      name: 'Second',
      clickCount: 0,
      uses: {}
    })
  );

  const queued = await engine.capture(added);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, ROW_KINDS.bookmark);
});

test('a delete writes a tombstone row and the document hides the bookmark', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const deleted = document({
    bookmarks: [],
    tombstones: [{ id: 'bm-1', deletedAt: iso(T2) }]
  });
  const queued = await engine.capture(deleted);

  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, ROW_KINDS.bookmark);
  assert.equal((await payloadOf(queued[0])).deletedAt, iso(T2));

  const rebuilt = engine.document();
  assert.equal(rebuilt.bookmarks.length, 0);
  assert.deepEqual(rebuilt.tombstones, [{ id: 'bm-1', deletedAt: iso(T2) }]);
});

test('a preference change writes one meta row', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const changed = document();
  changed.prefs = { iconOnly: true, updatedAt: T2 };

  const queued = await engine.capture(changed);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, ROW_KINDS.meta);
  assert.deepEqual((await payloadOf(queued[0])).prefs, { iconOnly: true, updatedAt: T2 });
});

test('another device\'s rows add their cell and leave this device\'s alone', async () => {
  const a = engineFor('devA');
  const b = engineFor('devB');
  await a.engine.capture(document());

  const other = document();
  other.bookmarks[0].clickCount = 0;
  other.bookmarks[0].uses = { devB: 7 };
  const queued = await b.engine.capture(other);

  assert.equal(await a.engine.applyServer(queued), true);
  const rebuilt = a.engine.document();
  assert.equal(rebuilt.bookmarks[0].uses.devA, 5);
  assert.equal(rebuilt.bookmarks[0].uses.devB, 7);
  assert.equal(rebuilt.bookmarks[0].clickCount, 0);
  assert.equal(rebuilt.bookmarks[0].uses.devA + rebuilt.bookmarks[0].uses.devB, 12);
});

test('a stale server cell cannot lower a count', async () => {
  const { engine } = engineFor();
  await engine.capture(document());

  const stale = await makeCountRow({
    vaultKey,
    hmacKey,
    rev: '000000001-0000-aaaaaaaa',
    id: 'bm-1',
    device: 'devA',
    n: 1
  });
  await engine.applyServer([stale]);

  assert.equal(engine.document().bookmarks[0].uses.devA, 5);
});

test('a legacy click count is preserved as a cell and survives the rebuild', async () => {
  const { engine } = engineFor();
  const legacy = document();
  legacy.bookmarks[0].clickCount = 4;
  legacy.bookmarks[0].uses = {};

  const queued = await engine.capture(legacy);
  const count = queued.find((row) => row.kind === ROW_KINDS.count);
  const payload = await payloadOf(count);

  assert.equal(payload.device, 'devA');
  assert.equal(payload.n, 4);
  assert.equal(engine.document().bookmarks[0].clickCount, 0);
  assert.equal(engine.document().bookmarks[0].uses.devA, 4);
});

test('an openCount from an older document becomes a legacy cell, not this device\'s', async () => {
  const { engine } = engineFor();
  const older = document();
  older.bookmarks[0].uses = {};
  delete older.bookmarks[0].clickCount;
  older.bookmarks[0].openCount = 4;

  const queued = await engine.capture(older);
  const count = queued.find((row) => row.kind === ROW_KINDS.count);
  const payload = await payloadOf(count);

  assert.equal(payload.device, 'legacy');
  assert.equal(payload.n, 4);
  assert.equal(engine.document().bookmarks[0].uses.legacy, 4);
});

test('migration puts clickCount in a legacy cell and keeps every device slot', async () => {
  const a = engineFor('devA');
  const b = engineFor('devB');
  const migrating = document();
  migrating.bookmarks[0].clickCount = 2;
  migrating.bookmarks[0].uses = { devA: 3, devB: 4 };

  const rows = await a.engine.capture(migrating, { migrate: true });
  const payloads = await Promise.all(
    rows.filter((row) => row.kind === ROW_KINDS.count).map((row) => payloadOf(row))
  );
  assert.deepEqual(
    payloads.map((payload) => [payload.device, payload.n]).sort(),
    [['devA', 3], ['devB', 4], ['legacy', 2]]
  );

  const rebuilt = a.engine.document();
  assert.equal(rebuilt.bookmarks[0].uses.devA, 3);
  assert.equal(rebuilt.bookmarks[0].uses.devB, 4);
  assert.equal(rebuilt.bookmarks[0].uses.legacy, 2);
  assert.equal(rebuilt.bookmarks[0].clickCount, 0);
  assert.equal(3 + 4 + 2, 9, 'the v1 total is preserved');

  /* A second device converting the same blob writes the same legacy cell, not a second one. */
  const otherRows = await b.engine.capture(migrating, { migrate: true });
  await a.engine.applyServer(otherRows);
  const after = a.engine.document();
  assert.equal(after.bookmarks[0].uses.devA, 3);
  assert.equal(after.bookmarks[0].uses.devB, 4);
  assert.equal(after.bookmarks[0].uses.legacy, 2);
});

test('a 200-bookmark v1 document migrates every bookmark and its count', async () => {
  const { engine } = engineFor();
  const large = document({
    bookmarks: Array.from({ length: 200 }, (_, index) =>
      bookmark({
        id: `bm-${index}`,
        url: `https://example.com/${index}`,
        name: `Example ${index}`,
        clickCount: 0,
        uses: { devA: 1 }
      })
    )
  });

  const rows = await engine.capture(large, { migrate: true });
  const rebuilt = engine.document();

  assert.equal(rebuilt.bookmarks.length, 200);
  assert.equal(
    rebuilt.bookmarks.reduce((total, entry) => total + (entry.uses.devA ?? 0), 0),
    200
  );
  assert.equal(
    rows.filter((row) => row.kind === ROW_KINDS.bookmark).length,
    200,
    'one bookmark row each'
  );
  assert.equal(
    rows.filter((row) => row.kind === ROW_KINDS.count).length,
    200,
    'one device cell each'
  );
});

test('hydrate rebuilds what capture wrote and keeps the sequence', async () => {
  const store = createRowStore(memoryRowAdapter());
  const first = createRowEngine({ vault: store, vaultKey, hmacKey, device: 'devA', now: () => T1 });
  await first.capture(document());
  await store.setSeq(9);

  const empty = createRowEngine({
    vault: createRowStore(memoryRowAdapter()),
    vaultKey,
    hmacKey,
    device: 'devA',
    now: () => T1
  });
  assert.equal(await empty.hydrate(), null);

  const next = createRowEngine({ vault: store, vaultKey, hmacKey, device: 'devA', now: () => T1 });
  const rebuilt = await next.hydrate();
  assert.equal(rebuilt.bookmarks.length, 1);
  assert.equal(rebuilt.bookmarks[0].uses.devA, 5);
  assert.equal(await next.seq(), 9);
});

test('the document adapter reads tombstones, cells and preferences from records', () => {
  const rows = [
    {
      key: 'k1',
      kind: ROW_KINDS.bookmark,
      rev: '000000001-0000-aaaaaaaa',
      seq: 1,
      payload: {
        id: 'bm-1',
        url: 'https://example.com/a',
        name: 'Example',
        createdAt: iso(T1),
        updatedAt: iso(T1)
      }
    },
    {
      key: 'k2',
      kind: ROW_KINDS.bookmark,
      rev: '000000002-0000-aaaaaaaa',
      seq: 2,
      payload: {
        id: 'bm-2',
        url: 'https://example.com/b',
        name: 'Gone',
        createdAt: iso(T1),
        updatedAt: iso(T1),
        deletedAt: iso(T2)
      }
    },
    {
      key: 'c1',
      kind: ROW_KINDS.count,
      rev: '000000003-0000-aaaaaaaa',
      seq: 3,
      payload: { id: 'bm-1', device: 'devA', n: 3, at: iso(T2) }
    },
    {
      key: 'c2',
      kind: ROW_KINDS.count,
      rev: '000000004-0000-aaaaaaaa',
      seq: 4,
      payload: { id: 'bm-1', device: 'legacy', n: 2 }
    },
    {
      key: 'm1',
      kind: ROW_KINDS.meta,
      rev: '000000005-0000-aaaaaaaa',
      seq: 5,
      payload: { prefs: { iconOnly: true } }
    }
  ];

  const document = documentFromRecords(rows, { device: 'devA' });
  assert.equal(document.bookmarks.length, 1);
  assert.equal(document.bookmarks[0].uses.devA, 3);
  assert.equal(document.bookmarks[0].uses.legacy, 2);
  assert.equal(document.bookmarks[0].clickCount, 0);
  assert.equal(document.bookmarks[0].lastClickedAt, iso(T2));
  assert.deepEqual(document.tombstones, [{ id: 'bm-2', deletedAt: iso(T2) }]);
  assert.deepEqual(document.prefs, { iconOnly: true });
  assert.equal(document.bookmarks[0].icon, null);
});
