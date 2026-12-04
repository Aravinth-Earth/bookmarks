/**
 * The v2 row model: pseudonymous keys, one revision per edit, and the merge rules.
 *
 * The tests name fixed moments and nonces, so a failure says which ordering it depends on. Every
 * refusal (a moved ciphertext, a swapped row, a lower count) is paired with the acceptance it
 * protects.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { sealUnpadded } from '../public/crypto.js';
import {
  ROW_KINDS,
  ROW_SCHEMA,
  TOMBSTONE_DAYS,
  compareRevisions,
  makeBookmarkRow,
  makeCountRow,
  makeDeviceRow,
  makeMetaRow,
  makeRevision,
  mergeBookmarkRecords,
  mergeCountRecords,
  mergeDeviceRecords,
  mergeMetaRecords,
  nextRevision,
  openRow,
  parseRevision,
  pruneCountRecords,
  pruneDeletedRecords,
  rowAssociated,
  rowKeyFor,
  sealRow,
  tombstoneExpired,
  totalCount,
  visibleBookmarkRecords
} from '../public/records.js';

const T1 = Date.UTC(2026, 0, 1, 10, 0, 0);
const T2 = Date.UTC(2026, 0, 2, 10, 0, 0);
const iso = (moment) => new Date(moment).toISOString();
const DAY = 24 * 60 * 60 * 1000;

const vaultKey = await crypto.subtle.importKey(
  'raw',
  new Uint8Array(32).fill(0x11),
  'AES-GCM',
  false,
  ['encrypt', 'decrypt']
);
const hmacKey = await crypto.subtle.importKey(
  'raw',
  new Uint8Array(32).fill(0x22),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);

function revision(at, seq = 0, nonce = 'aaaaaaaa') {
  return makeRevision({ at, seq, nonce });
}

function bookmark(overrides = {}) {
  return {
    id: 'bm-1',
    url: 'https://example.com/a',
    name: 'Example',
    createdAt: iso(T1),
    updatedAt: iso(T1),
    ...overrides
  };
}

function record(key, rev, payload) {
  return { key, rev, payload };
}

test('a revision sorts by moment, then sequence, then nonce', () => {
  const early = revision(T1, 0, 'aaaaaaaa');
  const laterInMillisecond = revision(T1, 1, 'aaaaaaaa');
  const laterMoment = revision(T1 + 1, 0, 'aaaaaaaa');
  const laterNonce = revision(T1, 0, 'aaaaaaab');

  assert.equal(compareRevisions(early, early), 0);
  assert.equal(compareRevisions(early, laterInMillisecond), -1);
  assert.equal(compareRevisions(laterInMillisecond, laterMoment), -1);
  assert.equal(compareRevisions(early, laterNonce), -1);
  assert.equal(compareRevisions(laterMoment, early), 1);

  assert.deepEqual(parseRevision(laterMoment), { at: T1 + 1, seq: 0, nonce: 'aaaaaaaa' });
});

test('a revision is fixed width, so the string order is the comparison order', () => {
  const moments = [T1, T1 + 1, T2, Date.UTC(2030, 0, 1)];
  const revisions = moments.map((at, index) => revision(at, index % 2, 'aaaaaaaa'));
  const sorted = [...revisions].sort((left, right) => compareRevisions(left, right));
  assert.deepEqual(sorted, revisions);
});

test('the next revision rises even when the clock goes backwards', () => {
  const last = revision(T1, 4, 'aaaaaaaa');
  const next = nextRevision(last, () => T1 - 60_000);
  const parsed = parseRevision(next);

  assert.equal(parseRevision(next).at, T1);
  assert.equal(parsed.seq, 5);
  assert.ok(compareRevisions(next, last) > 0);
});

test('a sequence overflow moves the moment by one', () => {
  const last = revision(T1, 36 ** 4 - 1, 'aaaaaaaa');
  const next = parseRevision(nextRevision(last, () => T1));
  assert.equal(next.at, T1 + 1);
  assert.equal(next.seq, 0);
});

test('a malformed revision is refused instead of compared', () => {
  assert.throws(() => parseRevision('nope'), /revision/);
  assert.throws(() => parseRevision('000000000-0000-aaaaaaa'), /revision/);
  assert.throws(() => makeRevision({ at: -1 }), /revision/);
});

test('a row key is a pseudonym, not the bookmark id', async () => {
  const key = await rowKeyFor(hmacKey, ROW_KINDS.bookmark, { id: 'bm-1' });
  const otherId = await rowKeyFor(hmacKey, ROW_KINDS.bookmark, { id: 'bm-2' });
  const count = await rowKeyFor(hmacKey, ROW_KINDS.count, { id: 'bm-1', device: 'dev-1' });
  const otherAccount = await crypto.subtle
    .importKey(
      'raw',
      new Uint8Array(32).fill(0x23),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    .then((key) => rowKeyFor(key, ROW_KINDS.bookmark, { id: 'bm-1' }));

  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(key, otherId);
  assert.notEqual(key, count);
  assert.notEqual(key, otherAccount);
  assert.equal(key.includes('bm-1'), false);
});

test('a bookmark row seals and opens with the same payload', async () => {
  const rev = revision(T1);
  const row = await makeBookmarkRow({
    vaultKey,
    hmacKey,
    rev,
    bookmark: bookmark({ pinned: true, color: '#aabbcc' })
  });

  assert.equal(row.v, ROW_SCHEMA);
  assert.equal(row.kind, ROW_KINDS.bookmark);
  assert.equal(row.rev, rev);
  assert.equal(row.seq, 0);
  assert.match(row.key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(row.ct.includes('example.com'), false);

  const opened = await openRow({ vaultKey, hmacKey, row });
  assert.deepEqual(opened, {
    id: 'bm-1',
    url: 'https://example.com/a',
    name: 'Example',
    createdAt: iso(T1),
    updatedAt: iso(T1),
    pinned: true,
    color: '#aabbcc'
  });
});

test('a count cell stays small', async () => {
  const row = await makeCountRow({
    vaultKey,
    hmacKey,
    rev: revision(T1),
    id: 'bm-1',
    device: '0123456789abcdef',
    n: 42,
    at: iso(T1)
  });
  const bytes = JSON.stringify(row).length;
  assert.ok(bytes < 400, `a count cell is ${bytes} bytes`);
  assert.equal((await openRow({ vaultKey, hmacKey, row })).n, 42);
});

test('a row cannot be moved to another key, kind or revision', async () => {
  const rev = revision(T1);
  const row = await makeBookmarkRow({ vaultKey, hmacKey, rev, bookmark: bookmark() });
  const otherKey = await rowKeyFor(hmacKey, ROW_KINDS.bookmark, { id: 'bm-2' });

  await assert.rejects(
    () => openRow({ vaultKey, hmacKey, row: { ...row, key: otherKey } }),
    /not sealed under this key/
  );
  await assert.rejects(
    () => openRow({ vaultKey, hmacKey, row: { ...row, kind: ROW_KINDS.count } }),
    /not sealed under this key/
  );
  await assert.rejects(
    () => openRow({ vaultKey, hmacKey, row: { ...row, rev: revision(T2) } }),
    /not sealed under this key/
  );

  const flipped = row.ct.slice(0, -1) + (row.ct.endsWith('A') ? 'B' : 'A');
  await assert.rejects(
    () => openRow({ vaultKey, hmacKey, row: { ...row, ct: flipped } }),
    /not sealed under this key/
  );
});

test('a ciphertext that opens under the right key is still refused if its subject moved', async () => {
  const rev = revision(T1);
  const keyForFirst = await rowKeyFor(hmacKey, ROW_KINDS.bookmark, { id: 'bm-1' });
  const payloadForSecond = bookmark({ id: 'bm-2' });
  const sealed = await sealUnpadded(
    vaultKey,
    payloadForSecond,
    rowAssociated(ROW_KINDS.bookmark, keyForFirst, rev)
  );

  await assert.rejects(
    () =>
      openRow({
        vaultKey,
        hmacKey,
        row: { v: ROW_SCHEMA, kind: ROW_KINDS.bookmark, key: keyForFirst, rev, seq: 0, ...sealed }
      }),
    /row key does not name the subject/
  );
});

test('bookmark metadata converges on the newer revision', () => {
  const older = record('k', revision(T1), bookmark({ name: 'Old' }));
  const newer = record('k', revision(T2), bookmark({ name: 'New' }));

  assert.equal(mergeBookmarkRecords(older, newer), newer);
  assert.equal(mergeBookmarkRecords(newer, older), newer);
  assert.equal(visibleBookmarkRecords([older, newer])[0].payload.name, 'New');
});

test('a tombstone hides the bookmark and a stale edit cannot bring it back', () => {
  const live = record('k', revision(T1), bookmark());
  const dead = record('k', revision(T2), bookmark({ deletedAt: iso(T2) }));
  const stale = record('k', revision(T1), bookmark({ name: 'Stale' }));

  assert.deepEqual(visibleBookmarkRecords([live, dead]), []);
  assert.deepEqual(visibleBookmarkRecords([stale, dead]), []);
  assert.equal(visibleBookmarkRecords([dead, live]).length, 0);
});

test('a later edit after a delete is a deliberate re-add and is visible', () => {
  const dead = record('k', revision(T1), bookmark({ deletedAt: iso(T1) }));
  const readded = record('k', revision(T2), bookmark({ name: 'Re-added' }));

  const visible = visibleBookmarkRecords([dead, readded]);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].payload.name, 'Re-added');
});

test('a tombstone is kept for the window and then pruned', () => {
  const dead = record('k', revision(T1), bookmark({ deletedAt: iso(T1) }));
  assert.equal(tombstoneExpired(dead, T1 + 1 * DAY), false);
  assert.equal(tombstoneExpired(dead, T1 + (TOMBSTONE_DAYS + 1) * DAY), true);

  const live = record('k2', revision(T1), bookmark({ id: 'bm-2' }));
  assert.deepEqual(
    pruneDeletedRecords([dead, live], T1 + (TOMBSTONE_DAYS + 1) * DAY).map((r) => r.payload.id),
    ['bm-2']
  );
});

test('count cells are removed only after the tombstone window, and a re-add keeps them', () => {
  const dead = record('k', revision(T1), bookmark({ deletedAt: iso(T1) }));
  const count = record('c', revision(T1), { id: 'bm-1', device: 'dev-1', n: 5 });

  assert.equal(pruneCountRecords([count], [dead], T1 + 30 * DAY).length, 1);
  assert.equal(pruneCountRecords([count], [dead], T1 + (TOMBSTONE_DAYS + 1) * DAY).length, 0);

  const readded = record('k', revision(T2), bookmark({ name: 'Back' }));
  assert.equal(
    pruneCountRecords([count], [dead, readded], T1 + (TOMBSTONE_DAYS + 1) * DAY).length,
    1
  );
});

test('a retried older cell cannot lower its count, and two devices add up', () => {
  const first = record('c1', revision(T1), { id: 'bm-1', device: 'dev-1', n: 5 });
  const retry = record('c1', revision(T1 - 1), { id: 'bm-1', device: 'dev-1', n: 3 });
  const lowerNewer = record('c1', revision(T2), { id: 'bm-1', device: 'dev-1', n: 2 });
  const otherDevice = record('c2', revision(T1), { id: 'bm-1', device: 'dev-2', n: 7 });

  assert.equal(mergeCountRecords(first, retry).payload.n, 5);
  assert.equal(mergeCountRecords(first, lowerNewer).payload.n, 5);
  assert.equal(totalCount([first, otherDevice], 'bm-1'), 12);
  assert.equal(totalCount([first, otherDevice]), 12);
  assert.throws(
    () => mergeCountRecords(first, { ...otherDevice, payload: { ...otherDevice.payload, device: 'dev-9' } }),
    /same bookmark and device/
  );
});

test('a device and the meta row converge on the newer revision', () => {
  const olderDevice = record('d', revision(T1), {
    device: 'dev-1',
    createdAt: iso(T1),
    lastSeenAt: iso(T1)
  });
  const newerDevice = record('d', revision(T2), {
    device: 'dev-1',
    createdAt: iso(T1),
    lastSeenAt: iso(T2)
  });
  assert.equal(mergeDeviceRecords(olderDevice, newerDevice), newerDevice);

  const olderMeta = record('m', revision(T1), { prefs: { iconOnly: false } });
  const newerMeta = record('m', revision(T2), { prefs: { iconOnly: true } });
  assert.equal(mergeMetaRecords(olderMeta, newerMeta), newerMeta);
});

test('the four payload builders create the matching kinds and subjects', async () => {
  const rev = revision(T1);
  const device = await makeDeviceRow({
    vaultKey,
    hmacKey,
    rev,
    device: 'dev-1',
    createdAt: iso(T1),
    lastSeenAt: iso(T2)
  });
  const meta = await makeMetaRow({
    vaultKey,
    hmacKey,
    rev,
    prefs: { iconOnly: false },
    activity: []
  });

  assert.equal(device.kind, ROW_KINDS.device);
  assert.equal(meta.kind, ROW_KINDS.meta);
  assert.equal((await openRow({ vaultKey, hmacKey, row: device })).lastSeenAt, iso(T2));
  assert.deepEqual(await openRow({ vaultKey, hmacKey, row: meta }), {
    prefs: { iconOnly: false },
    activity: []
  });
});

test('a row with a script URL or an unknown kind is refused before it is sealed', async () => {
  await assert.rejects(
    () =>
      makeBookmarkRow({
        vaultKey,
        hmacKey,
        rev: revision(T1),
        bookmark: bookmark({ url: 'javascript:alert(1)' })
      }),
    /http or https/
  );

  await assert.rejects(
    () =>
      sealRow({
        vaultKey,
        hmacKey,
        kind: 'other',
        rev: revision(T1),
        payload: bookmark()
      }),
    /not a row kind/
  );
});
