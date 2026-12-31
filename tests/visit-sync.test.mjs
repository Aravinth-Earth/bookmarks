/**
 * Visits cross the wire only as sealed immutable chunks.
 *
 * The chunk helpers are pure, the store keeps the sync cursors beside the log, and the account object appends
 * chunks in order and serves them after a cursor. No plaintext address or time is ever a server field.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { keyFromBytes } from '../public/crypto.js';
import { createVisitStore } from '../public/visit-store.js';
import {
  EARLIER_CHUNK_SIZE,
  VISIT_CHUNK_SIZE,
  advanceCursors,
  chunkEarlierRows,
  chunkVisits,
  digestEarlierRows,
  openFeedChunk,
  openVisitChunk,
  pendingVisits,
  sealEarlierChunk,
  sealVisitChunk
} from '../public/visit-sync.js';
import { Vault } from '../src/vault.js';

const KEY_BYTES = Buffer.alloc(32, 7).toString('base64url');
const ACCOUNT = 'a'.repeat(64);
const TOKEN = 't'.repeat(40);

const at = (ms) => ({ url: `https://a.example/${ms}`, visitedMs: ms, profileId: 'p1' });

test('pending visits skip what a profile cursor already sent and chunk into batches of fifty', () => {
  const visits = Array.from({ length: 120 }, (_, index) => at(1_000 + index));
  assert.equal(VISIT_CHUNK_SIZE, 50);
  assert.equal(
    pendingVisits(visits, { p1: { ms: 1_000 + 69, sent: ['https://a.example/1069'] } }).length,
    50,
    'a cursor names the moment and the addresses already sent at it'
  );

  const chunks = chunkVisits(visits, {});
  assert.deepEqual(chunks.map((chunk) => chunk.length), [50, 50, 20]);
  const next = advanceCursors({}, chunks[0]);
  assert.deepEqual(next.p1, { ms: 1_049, sent: ['https://a.example/1049'] });
  assert.equal(pendingVisits(visits, next).length, 70, 'a delivered chunk is not offered again');
});

test('visits sharing a timestamp are all sent even when a chunk boundary falls between them', () => {
  const sameMs = [
    { url: 'https://a.example/one', visitedMs: 1_000, profileId: 'p1' },
    { url: 'https://a.example/two', visitedMs: 1_000, profileId: 'p1' },
    { url: 'https://a.example/three', visitedMs: 1_001, profileId: 'p1' }
  ];
  const chunks = chunkVisits(sameMs, {}, 1);
  assert.equal(chunks.length, 3, 'one visit per chunk makes the shared moment a boundary');
  let cursors = {};
  const sent = [];
  for (const chunk of chunks) {
    sent.push(...chunk);
    cursors = advanceCursors(cursors, chunk);
  }
  assert.equal(sent.length, 3, 'the second visit at the same millisecond is not skipped');
  assert.deepEqual(cursors.p1, { ms: 1_001, sent: ['https://a.example/three'] });
  assert.equal(pendingVisits(sameMs, cursors).length, 0);
  assert.equal(pendingVisits(sameMs, { p1: 1_000 }).length, 3, 'an old numeric cursor resends the boundary once');
});

test('a sealed chunk opens under the same account and key only, and never with a plaintext address', async () => {
  const key = await keyFromBytes(KEY_BYTES);
  const visits = [at(1_700_000_000_000), at(1_700_000_001_000)];
  const sealed = await sealVisitChunk(key, visits, ACCOUNT);

  assert.equal(typeof sealed.iv, 'string');
  assert.equal(sealed.ct.includes('a.example'), false, 'the ciphertext carries no address');

  const opened = await openVisitChunk(key, sealed, ACCOUNT);
  assert.deepEqual(opened, visits);

  await assert.rejects(() => openVisitChunk(key, sealed, 'b'.repeat(64)), 'another account refuses the chunk');
  const otherKey = await keyFromBytes(Buffer.alloc(32, 9).toString('base64url'));
  await assert.rejects(() => openVisitChunk(otherKey, sealed, ACCOUNT), 'another key refuses the chunk');
});

test('the visit store keeps sync cursors beside the log and clears them together', async () => {
  const store = createVisitStore({ indexedDB: null });
  await store.merge([at(10)]);
  await store.setMeta('visits-sync:acct', { cursors: { p1: 10 }, afterSeq: 3 });
  assert.deepEqual(await store.meta('visits-sync:acct'), { cursors: { p1: 10 }, afterSeq: 3 });

  await store.clear();
  assert.equal(await store.meta('visits-sync:acct'), null);
  assert.deepEqual(await store.all(), []);
});

function memoryStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined;
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    async list({ prefix = '' } = {}) {
      return new Map(
        [...map].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])
      );
    },
    raw: map
  };
}

function objectUnderTest() {
  const storage = memoryStorage();
  const ctx = { storage, id: { name: ACCOUNT } };
  const env = { ADMIN_SECRET: '0123456789abcdef0123456789abcdef' };
  const vault = new Vault(ctx, env, { now: () => 1_700_000_000_000 });
  return { storage, vault };
}

function request(path, { method = 'GET', body, token = TOKEN } = {}) {
  return new Request(`https://vault${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function seedSession(storage) {
  const hash = createHash('sha256').update(TOKEN).digest('base64url');
  await storage.put('account', { accountId: ACCOUNT, createdAt: 1, lastSeenAt: 1 });
  await storage.put(`session:${hash}`, { id: 'place', createdAt: 1, lastSeenAt: 1, expiresAt: 9_999_999_999_999 });
}

test('the account object appends sealed visit chunks in order and serves them after a cursor', async () => {
  const { storage, vault } = objectUnderTest();
  await seedSession(storage);

  const first = await vault.fetch(
    request('/visits', { method: 'POST', body: { iv: 'A'.repeat(16), ct: 'a'.repeat(40) } })
  );
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { seq: 1, at: 1_700_000_000_000 });

  const second = await vault.fetch(
    request('/visits', { method: 'POST', body: { iv: 'B'.repeat(16), ct: 'b'.repeat(40) } })
  );
  assert.equal(second.status, 201);
  assert.equal((await second.json()).seq, 2);

  const all = await (await vault.fetch(request('/visits?after=0'))).json();
  assert.equal(all.head, 2);
  assert.deepEqual(all.chunks.map((chunk) => chunk.seq), [1, 2]);

  const afterOne = await (await vault.fetch(request('/visits?after=1'))).json();
  assert.deepEqual(afterOne.chunks.map((chunk) => chunk.seq), [2]);

  /* A row is immutable: there is no verb that edits or deletes one. */
  const refused = await vault.fetch(request('/visits', { method: 'DELETE' }));
  assert.equal(refused.status, 405);
});

test('the visit feed pages in order after a cursor and stops at the head', async () => {
  const { storage, vault } = objectUnderTest();
  await seedSession(storage);
  for (let index = 0; index < 25; index += 1) {
    const made = await vault.fetch(
      request('/visits', { method: 'POST', body: { iv: 'A'.repeat(16), ct: 'a'.repeat(40) } })
    );
    assert.equal((await made.json()).seq, index + 1);
  }

  const first = await (await vault.fetch(request('/visits?after=0'))).json();
  assert.equal(first.head, 25);
  assert.deepEqual(first.chunks.map((chunk) => chunk.seq), Array.from({ length: 20 }, (_, index) => index + 1));

  const second = await (await vault.fetch(request('/visits?after=20'))).json();
  assert.deepEqual(second.chunks.map((chunk) => chunk.seq), [21, 22, 23, 24, 25]);

  const done = await (await vault.fetch(request('/visits?after=25'))).json();
  assert.deepEqual(done, { head: 25, chunks: [] });
});

test('a visit chunk needs a session and carries only an iv and a ciphertext', async () => {
  const { storage, vault } = objectUnderTest();
  await seedSession(storage);

  const anon = await vault.fetch(request('/visits', { method: 'POST', body: { iv: 'A'.repeat(16), ct: 'a'.repeat(40) }, token: null }));
  assert.equal(anon.status, 401);

  const badCt = await vault.fetch(
    request('/visits', { method: 'POST', body: { iv: 'A'.repeat(16), ct: 'not base64url!' } })
  );
  assert.equal(badCt.status, 400);

  const huge = await vault.fetch(
    request('/visits', { method: 'POST', body: { iv: 'A'.repeat(16), ct: 'a'.repeat(100_000) } })
  );
  assert.equal(huge.status, 400);

  /* Nothing was stored by a refused request. */
  const feed = await (await vault.fetch(request('/visits?after=0'))).json();
  assert.deepEqual(feed, { head: 0, chunks: [] });
});

test('a vault sealed with argon2id (no PBKDF2 count) is accepted, and a nonsense count is refused', async () => {
  const { storage, vault } = objectUnderTest();
  await seedSession(storage);

  const body = (iterations) => ({
    method: 'PUT',
    body: {
      baseVersion: 0,
      iv: 'A'.repeat(16),
      ct: 'c'.repeat(120),
      ...(iterations === undefined ? {} : { iterations })
    }
  });

  /* A strong vault sends zero (or nothing): it has no PBKDF2 work factor to store. */
  for (const iterations of [0, undefined]) {
    const response = await vault.fetch(request('/vault', body(iterations)));
    assert.equal(response.status, 200, `iterations ${iterations} is accepted`);
    const stored = storage.raw.get('vault');
    assert.equal(stored.iterations, undefined, 'no count is stored for an argon2id vault');
    /* Reset the version so the next pass starts from an empty store shape. */
    await storage.delete('vault');
  }

  /* A count inside the PBKDF2 range is kept, and one outside it is still refused. */
  const withCount = await vault.fetch(request('/vault', body(600_000)));
  assert.equal(withCount.status, 200);
  assert.equal(storage.raw.get('vault').iterations, 600_000);

  const bad = await vault.fetch(request('/vault', body(1_000)));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'bad_iterations');
});

test('earlier counts travel in marked sealed chunks that open only under the same key and account', async () => {
  const key = await keyFromBytes(KEY_BYTES);
  const rows = [
    { url: 'https://a.example/', source: 'uses:one', visits: 500, firstSeenAt: '2024-01-01T00:00:00.000Z' },
    { url: 'https://a.example/', source: 'uses:two', visits: 300 },
    { url: 'https://a.example/', visits: 9 },
    { url: 'javascript:alert(1)', source: 'click', visits: 5 }
  ];
  const sealed = await sealEarlierChunk(key, rows, ACCOUNT);
  assert.equal(sealed.ct.includes('a.example'), false, 'no address in the clear');

  const opened = await openFeedChunk(key, sealed, ACCOUNT);
  assert.equal(opened.kind, 'earlier');
  assert.deepEqual(
    opened.rows.map((row) => [row.source, row.visits]),
    [
      ['legacy', 9],
      ['uses:one', 500],
      ['uses:two', 300]
    ],
    'the unsourced count reads as the legacy source and a bad URL is dropped'
  );

  await assert.rejects(() => openFeedChunk(key, sealed, 'b'.repeat(64)), 'another account refuses the chunk');
  const otherKey = await keyFromBytes(Buffer.alloc(32, 9).toString('base64url'));
  await assert.rejects(() => openFeedChunk(otherKey, sealed, ACCOUNT), 'another key refuses the chunk');
  await assert.rejects(() => openVisitChunk(key, sealed, ACCOUNT), /carries a list/, 'the old visit reader refuses a marked chunk');

  /* A visit chunk keeps its original array shape and still opens through the shared reader. */
  const visits = [at(1_700_000_000_000), at(1_700_000_001_000)];
  const visitSealed = await sealVisitChunk(key, visits, ACCOUNT);
  const feed = await openFeedChunk(key, visitSealed, ACCOUNT);
  assert.deepEqual(feed, { kind: 'visits', visits });
  assert.deepEqual(await openVisitChunk(key, visitSealed, ACCOUNT), visits);
});

test('earlier rows chunk deterministically and their digest changes only when the counts change', async () => {
  const rows = Array.from({ length: 120 }, (_, index) => ({
    url: `https://site${String(index).padStart(3, '0')}.example/`,
    source: 'uses:one',
    visits: index + 1
  }));
  const chunks = chunkEarlierRows(rows);
  assert.equal(EARLIER_CHUNK_SIZE, 50);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [50, 50, 20]);
  assert.deepEqual(chunkEarlierRows([...rows].reverse()), chunks, 'input order does not change the chunks');

  const a = await digestEarlierRows(rows);
  const b = await digestEarlierRows([...rows].reverse());
  assert.equal(a, b, 'the digest is order-independent');
  const changed = rows.map((row, index) => (index === 0 ? { ...row, visits: row.visits + 1 } : row));
  assert.notEqual(await digestEarlierRows(changed), a, 'a changed count changes the digest');
  assert.match(a, /^[0-9a-f]{64}$/);

  const duplicate = await digestEarlierRows([...rows, rows[0]]);
  assert.equal(duplicate, a, 'a repeated row does not change the digest');
});
