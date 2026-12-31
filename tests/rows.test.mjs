/**
 * The server's row table: revision ordering, the sequence, pages, the cap and validation.
 *
 * The tests use a real in-memory SQLite database through the same `exec` shape the Durable
 * Object exposes, so the SQL itself is exercised rather than a mock of it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_ROW_CT_CHARS,
  MAX_SYNC_ROWS,
  RowError,
  RowStore
} from '../src/rows.js';

function database() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...params) {
      const statement = db.prepare(query);
      if (/^\s*(select|with)\b/i.test(query)) {
        const rows = statement.all(...params);
        return { toArray: () => rows, one: () => rows[0] ?? null };
      }
      statement.run(...params);
      return { toArray: () => [], one: () => null };
    }
  };
  return { db, sql };
}

const keyA = 'a'.repeat(43);
const keyB = 'b'.repeat(43);
const keyC = 'c'.repeat(43);

function revision(n) {
  return `${(1000 + n).toString(36).padStart(9, '0')}-0000-aaaaaaaa`;
}

function row(key, rev = revision(1), overrides = {}) {
  return {
    v: 1,
    kind: 'bookmark',
    key,
    rev,
    iv: 'i'.repeat(16),
    ct: 'c'.repeat(120),
    ...overrides
  };
}

test('a new row gets the next sequence and the head moves with it', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  assert.equal(store.head(), 0);
  const result = store.apply([row(keyA)]);

  assert.equal(result.head, 1);
  assert.deepEqual(result.applied, [keyA]);
  assert.deepEqual(result.conflicts, []);
  assert.equal(store.head(), 1);
  assert.equal(store.count(), 1);
  assert.equal(store.get(keyA).seq, 1);
  assert.equal(store.get(keyA).v, 1, 'a row read back names the envelope schema');
});

test('a newer revision replaces the row and takes a new sequence', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  store.apply([row(keyA, revision(1))]);
  store.apply([row(keyA, revision(2), { ct: 'd'.repeat(120) })]);

  assert.equal(store.head(), 2);
  assert.equal(store.count(), 1, 'one key still has one row');
  assert.equal(store.get(keyA).seq, 2);
  assert.equal(store.get(keyA).rev, revision(2));

  const page = store.changesSince(1, 10);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].rev, revision(2));
  assert.equal(page.rows[0].v, 1, 'the feed keeps the envelope schema');
});

test('a stale or equal revision is ignored and its winner is returned', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  store.apply([row(keyA, revision(2))]);
  const stale = store.apply([row(keyA, revision(1))]);
  const equal = store.apply([row(keyA, revision(2))]);

  assert.equal(stale.applied.length, 0);
  assert.equal(stale.head, 1);
  assert.equal(stale.conflicts[0].rev, revision(2));
  assert.equal(equal.applied.length, 0);
  assert.equal(equal.conflicts[0].rev, revision(2));
  assert.equal(store.head(), 1);
});

test('one row does not appear twice when it changed twice after since', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  store.apply([row(keyA, revision(1))]);
  store.apply([row(keyA, revision(2))]);

  const page = store.changesSince(0, 10);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].rev, revision(2));
});

test('the change feed pages by sequence and ends with a null next', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  for (const [key, n] of [[keyA, 1], [keyB, 2], [keyC, 3]]) {
    store.apply([row(key, revision(n))]);
  }

  const first = store.changesSince(0, 2);
  assert.equal(first.rows.length, 2);
  assert.equal(first.next, 2);

  const second = store.changesSince(first.next, 2);
  assert.deepEqual(second.rows.map((entry) => entry.key), [keyC]);
  assert.equal(second.next, null);

  const empty = store.changesSince(3, 2);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.next, null);
});

test('the manifest pages by key and a cursor resumes exactly after it', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  for (const [key, n] of [[keyA, 1], [keyB, 2], [keyC, 3]]) {
    store.apply([row(key, revision(n))]);
  }

  const first = store.manifest(2, '');
  assert.deepEqual(first.rows.map((entry) => entry.key), [keyA, keyB]);
  assert.equal(first.next, keyB);

  const second = store.manifest(2, first.next);
  assert.deepEqual(second.rows.map((entry) => entry.key), [keyC]);
  assert.equal(second.next, null);
});

test('a batch over the cap writes nothing', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  const result = store.apply([row(keyA), row(keyB)], { maxBytes: 100 });

  assert.ok(result.quota);
  assert.equal(result.quota.limit, 100);
  assert.equal(store.head(), 0);
  assert.equal(store.count(), 0);
});

test('a stale row in a batch does not count against the cap', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  store.apply([row(keyA, revision(2))]);
  const before = store.bytes();
  const result = store.apply([row(keyA, revision(1)), row(keyB, revision(1))], {
    maxBytes: before + 500
  });

  assert.equal(result.applied.length, 1);
  assert.equal(result.conflicts.length, 1);
  assert.equal(store.count(), 2);
});

test('every malformed row is refused before anything is written', () => {
  const { sql } = database();
  const store = new RowStore(sql);
  const cases = [
    row('short'),
    row(keyA, 'not-a-revision'),
    row(keyA, revision(1), { kind: 'other' }),
    row(keyA, revision(1), { iv: 'too-short' }),
    row(keyA, revision(1), { ct: '' }),
    row(keyA, revision(1), { ct: '!'.repeat(20) }),
    row(keyA, revision(1), { ct: 'c'.repeat(MAX_ROW_CT_CHARS + 1) })
  ];

  for (const bad of cases) {
    assert.throws(() => store.apply([bad]), RowError);
  }
  assert.equal(store.count(), 0);
  assert.equal(store.head(), 0);
});

test('a batch larger than the row ceiling is refused', () => {
  const { sql } = database();
  const store = new RowStore(sql);
  const rows = Array.from({ length: MAX_SYNC_ROWS + 1 }, (_, index) =>
    row((index.toString(36) + 'a'.repeat(42)).slice(0, 43), revision(index + 1))
  );

  assert.throws(() => store.apply(rows), RowError);
  assert.equal(store.count(), 0);
});

test('a fresh place hydrates 200 bookmarks and 15 devices from the manifest', () => {
  const { sql } = database();
  const store = new RowStore(sql);
  const rows = [];

  const keyFor = (prefix, index) => (prefix + index + 'a'.repeat(43)).slice(0, 43);
  for (let index = 0; index < 200; index += 1) {
    rows.push(row(keyFor('b', index), revision(index + 1), { kind: 'bookmark' }));
  }
  for (let index = 0; index < 15; index += 1) {
    rows.push(row(keyFor('d', index), revision(200 + index), { kind: 'device' }));
  }

  store.apply(rows);

  const first = store.manifest(200, '');
  assert.equal(first.rows.length, 200);
  assert.ok(first.next);

  const second = store.manifest(200, first.next);
  assert.equal(second.rows.length, 15);
  assert.equal(second.next, null);
  assert.equal(first.rows.length + second.rows.length, 215);
  assert.equal(store.changesSince(0, 500).rows.length, 215);
});

test('clearing removes the rows and resets the sequence', () => {
  const { sql } = database();
  const store = new RowStore(sql);

  store.apply([row(keyA), row(keyB)]);
  store.clear();

  assert.equal(store.count(), 0);
  assert.equal(store.head(), 0);
  assert.equal(store.bytes(), 0);
});
