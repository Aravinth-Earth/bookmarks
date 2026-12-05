/**
 * The v2 account routes: push and pull, the change feed, the manifest and the socket.
 *
 * The account is written directly and the session is obtained through the real challenge/proof
 * path, so the tests exercise the same authorization the page uses. The row table is a real
 * in-memory SQLite database behind the Durable Object's `exec` shape.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { Vault } from '../src/vault.js';
import { RowStore } from '../src/rows.js';
import { deriveAccount, proveAuth } from '../public/crypto.js';
import { WORDLIST } from '../public/wordlist.js';

const PHRASE = WORDLIST.slice(0, 13).join(' ');
const ACCOUNT = await deriveAccount(PHRASE);
const ADMIN_SECRET = 'test-admin-secret-0123456789-abcdefgh';

class FakeSocket {
  constructor() {
    this.sent = [];
  }

  send(value) {
    this.sent.push(value);
  }
}

globalThis.WebSocketPair = class {
  constructor() {
    this[0] = new FakeSocket();
    this[1] = new FakeSocket();
  }
};

function storage() {
  const map = new Map();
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

  return {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    async list({ prefix = '' } = {}) {
      return new Map(
        [...map]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => [key, structuredClone(value)])
      );
    },
    async setAlarm() {},
    async deleteAlarm() {},
    async deleteAll() {
      map.clear();
    },
    sql,
    raw: map
  };
}

function harness() {
  const store = storage();
  const sockets = [];
  const ctx = {
    storage: store,
    id: { name: ACCOUNT.accountId },
    acceptWebSocket: (socket) => sockets.push(socket),
    getWebSockets: () => sockets
  };
  const vault = new Vault(ctx, { ADMIN_SECRET }, { now: () => 2_000_000 });

  /* The account record the challenge and login paths read. The proof still has to be correct,
     so this is the same credential a provisioned account would hold. */
  store.raw.set('account', {
    accountId: ACCOUNT.accountId,
    authSecret: ACCOUNT.authSecret,
    plan: 'free',
    createdAt: 1,
    lastSeenAt: 1
  });

  return { vault, storage: store, sockets, ctx };
}

function request(path, { method = 'POST', body, headers = {} } = {}) {
  return new Request(`https://vault${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function read(response) {
  return { status: response.status, body: await response.json() };
}

async function login(harness) {
  const challenge = await read(await harness.vault.fetch(request('/challenge')));
  assert.equal(challenge.status, 200);

  const proof = await proveAuth(ACCOUNT.authSecret, ACCOUNT.accountId, challenge.body.nonce);
  const answer = await read(await harness.vault.fetch(request('/login', { body: { proof } })));
  assert.equal(answer.status, 200);
  return answer.body.token;
}

const keyA = 'a'.repeat(43);
const keyB = 'b'.repeat(43);
const keyC = 'c'.repeat(43);

function revision(n) {
  return `${(1000 + n).toString(36).padStart(9, '0')}-0000-aaaaaaaa`;
}

function row(key, rev = revision(1)) {
  return {
    v: 1,
    kind: 'bookmark',
    key,
    rev,
    iv: 'i'.repeat(16),
    ct: 'c'.repeat(120)
  };
}

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

async function sync(harness, token, body) {
  return read(
    await harness.vault.fetch(request('/sync', { body, headers: auth(token) }))
  );
}

test('sync needs a session', async () => {
  const harnessed = harness();
  const refused = await read(
    await harnessed.vault.fetch(request('/sync', { body: { since: 0, rows: [] } }))
  );

  assert.equal(refused.status, 401);
  assert.equal(refused.body.error, 'unauthorized');
});

test('a push applies its row and the same round trip pulls it', async () => {
  const harnessed = harness();
  const token = await login(harnessed);

  const answer = await sync(harnessed, token, { since: 0, rows: [row(keyA)] });

  assert.equal(answer.status, 200);
  assert.equal(answer.body.seq, 1);
  assert.equal(answer.body.applied, 1);
  assert.equal(answer.body.rows.length, 1);
  assert.equal(answer.body.rows[0].key, keyA);
  assert.equal(answer.body.rows[0].seq, 1);
  assert.equal(answer.body.rows[0].v, 1);
  assert.equal(answer.body.protocol, 'v2');
});

test('a pull-only round trip answers the sequence and no rows', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });

  const answer = await sync(harnessed, token, { since: 1, rows: [] });

  assert.equal(answer.status, 200);
  assert.equal(answer.body.seq, 1);
  assert.equal(answer.body.applied, 0);
  assert.deepEqual(answer.body.rows, []);
});

test('a newer row wins and a stale push is answered with the winner', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await sync(harnessed, token, { since: 0, rows: [row(keyA, revision(1))] });

  const newer = await sync(harnessed, token, {
    since: 1,
    rows: [row(keyA, revision(2))]
  });
  assert.equal(newer.body.seq, 2);
  assert.equal(newer.body.applied, 1);

  const stale = await sync(harnessed, token, {
    since: 2,
    rows: [row(keyA, revision(1))]
  });
  assert.equal(stale.body.seq, 2);
  assert.equal(stale.body.applied, 0);
  assert.equal(stale.body.rows.length, 1);
  assert.equal(stale.body.rows[0].rev, revision(2));
});

test('the change feed pages from a sequence and says when the client is ahead', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await sync(harnessed, token, {
    since: 0,
    rows: [row(keyA, revision(1)), row(keyB, revision(2))]
  });

  const first = await read(
    await harnessed.vault.fetch(
      request('/changes?since=0&limit=1', { method: 'GET', headers: auth(token) })
    )
  );
  assert.equal(first.status, 200);
  assert.equal(first.body.seq, 2);
  assert.equal(first.body.rows.length, 1);
  assert.equal(first.body.next, 1);

  const second = await read(
    await harnessed.vault.fetch(
      request(`/changes?since=${first.body.next}&limit=10`, {
        method: 'GET',
        headers: auth(token)
      })
    )
  );
  assert.equal(second.body.rows.length, 1);
  assert.equal(second.body.rows[0].key, keyB);
  assert.equal(second.body.next, null);

  const ahead = await read(
    await harnessed.vault.fetch(
      request('/changes?since=99', { method: 'GET', headers: auth(token) })
    )
  );
  assert.equal(ahead.body.reset, true);
  assert.deepEqual(ahead.body.rows, []);

  const invalid = await read(
    await harnessed.vault.fetch(
      request('/changes?since=nope', { method: 'GET', headers: auth(token) })
    )
  );
  assert.equal(invalid.status, 400);
});

test('the manifest pages by key', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await sync(harnessed, token, {
    since: 0,
    rows: [row(keyA, revision(1)), row(keyB, revision(2)), row(keyC, revision(3))]
  });

  const first = await read(
    await harnessed.vault.fetch(
      request('/manifest?limit=2', { method: 'GET', headers: auth(token) })
    )
  );
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.rows.map((entry) => entry.key), [keyA, keyB]);
  assert.equal(first.body.next, keyB);

  const second = await read(
    await harnessed.vault.fetch(
      request(`/manifest?limit=2&cursor=${first.body.next}`, {
        method: 'GET',
        headers: auth(token)
      })
    )
  );
  assert.deepEqual(second.body.rows.map((entry) => entry.key), [keyC]);
  assert.equal(second.body.next, null);
});

test('a malformed row is refused and nothing is written', async () => {
  const harnessed = harness();
  const token = await login(harnessed);

  const answer = await sync(harnessed, token, {
    since: 0,
    rows: [{ ...row(keyA), key: 'short' }]
  });

  assert.equal(answer.status, 400);
  assert.equal(answer.body.error, 'invalid');
  assert.equal(new RowStore(harnessed.storage.sql).count(), 0);
});

test('the socket handshake carries the session and tells the head, then a push notifies it', async () => {
  const harnessed = harness();
  const token = await login(harnessed);

  const upgraded = await harnessed.vault.upgradeSocket(
    request('/socket', {
      method: 'GET',
      headers: { 'sec-websocket-protocol': `bookmarks.v2, bearer.${token}` }
    })
  );

  assert.equal(upgraded.protocol, 'bookmarks.v2');
  assert.equal(harnessed.sockets.length, 1);
  assert.deepEqual(JSON.parse(harnessed.sockets[0].sent[0]), { type: 'hello', seq: 0 });

  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });

  assert.deepEqual(JSON.parse(harnessed.sockets[0].sent[1]), { type: 'change', seq: 1 });

  const denied = await harnessed.vault.upgradeSocket(request('/socket', { method: 'GET' }));
  assert.equal(denied.status, 401);
});

test('a closed socket does not stop the others hearing a change', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  const offered = {
    method: 'GET',
    headers: { 'sec-websocket-protocol': `bookmarks.v2, bearer.${token}` }
  };

  const first = await harnessed.vault.upgradeSocket(request('/socket', offered));
  const second = await harnessed.vault.upgradeSocket(request('/socket', offered));
  assert.equal(first.protocol, 'bookmarks.v2');
  assert.equal(second.protocol, 'bookmarks.v2');
  assert.equal(harnessed.sockets.length, 2);

  /* The runtime closes a socket by itself; a send to one that is gone must not stop the loop. */
  harnessed.sockets[0].send = () => {
    throw new Error('the socket is closed');
  };

  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });

  assert.deepEqual(JSON.parse(harnessed.sockets[1].sent[1]), { type: 'change', seq: 1 });
});

test('a ping is answered with the current head, and a bad message is ignored', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await harnessed.vault.upgradeSocket(
    request('/socket', {
      method: 'GET',
      headers: { 'sec-websocket-protocol': `bookmarks.v2, bearer.${token}` }
    })
  );
  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });

  await harnessed.vault.webSocketMessage(harnessed.sockets[0], JSON.stringify({ type: 'ping' }));
  assert.deepEqual(JSON.parse(harnessed.sockets[0].sent.at(-1)), { type: 'pong', seq: 1 });

  await harnessed.vault.webSocketMessage(harnessed.sockets[0], 'not json');
  assert.deepEqual(JSON.parse(harnessed.sockets[0].sent.at(-1)), { type: 'pong', seq: 1 });
});

test('the feed and the manifest need a session too', async () => {
  const harnessed = harness();

  for (const path of ['/changes', '/manifest']) {
    const refused = await read(
      await harnessed.vault.fetch(request(path, { method: 'GET' }))
    );
    assert.equal(refused.status, 401);
  }
});

test('the first v2 session keeps the v1 blob until every live place reports v2', async () => {
  const harnessed = harness();
  harnessed.storage.raw.set('vault', {
    version: 1,
    iv: 'i'.repeat(16),
    ct: 'c'.repeat(50),
    updatedAt: 1
  });
  const first = await login(harnessed);
  const second = await login(harnessed);

  await sync(harnessed, first, { since: 0, rows: [row(keyA)] });
  assert.equal(harnessed.storage.raw.has('vault'), true, 'a v1 place is still signed in');
  assert.equal(harnessed.storage.raw.get('account').protocol, 'v2');

  const page = await read(
    await harnessed.vault.fetch(
      request('/changes?since=0', { method: 'GET', headers: auth(second) })
    )
  );
  assert.equal(page.status, 200);
  assert.equal(harnessed.storage.raw.has('vault'), false, 'the last live place is on v2');
  assert.ok(Number.isInteger(harnessed.storage.raw.get('account').blobRetiredAt));

  const oldRead = await read(
    await harnessed.vault.fetch(request('/vault', { method: 'GET', headers: auth(first) }))
  );
  assert.equal(oldRead.status, 404, 'the retired blob is not served');

  const status = await read(await harnessed.vault.fetch(request('/status', { method: 'GET' })));
  assert.equal(status.body.protocol, 'v2');
  assert.equal(status.body.blob, false);

  /* A rollback writes the blob again. Once every live place is v2 again, it retires again. */
  harnessed.storage.raw.set('vault', {
    version: 2,
    iv: 'i'.repeat(16),
    ct: 'd'.repeat(50),
    updatedAt: 2
  });
  await read(
    await harnessed.vault.fetch(
      request('/changes?since=0', { method: 'GET', headers: auth(first) })
    )
  );
  assert.equal(harnessed.storage.raw.has('vault'), false);
});

test('a v2 report without rows does not retire the blob', async () => {
  const harnessed = harness();
  harnessed.storage.raw.set('vault', {
    version: 1,
    iv: 'i'.repeat(16),
    ct: 'c'.repeat(50),
    updatedAt: 1
  });
  const token = await login(harnessed);

  const page = await read(
    await harnessed.vault.fetch(
      request('/changes?since=0', { method: 'GET', headers: auth(token) })
    )
  );
  assert.equal(page.status, 200);
  assert.equal(harnessed.storage.raw.has('vault'), true, 'there is nothing to roll back to yet');

  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });
  assert.equal(harnessed.storage.raw.has('vault'), false);
});

test('admin stats carry rows, places and today traffic', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });
  await read(
    await harnessed.vault.fetch(
      request('/changes?since=1', { method: 'GET', headers: auth(token) })
    )
  );

  const stats = await read(
    await harnessed.vault.fetch(
      request('/admin-stats', {
        method: 'GET',
        headers: { 'x-admin-secret': ADMIN_SECRET }
      })
    )
  );
  assert.equal(stats.status, 200);
  assert.equal(stats.body.protocol, 'v2');
  assert.equal(stats.body.rows.rows, 1);
  assert.ok(stats.body.rows.bytes > 0);
  assert.ok(stats.body.rows.head >= 1);
  assert.equal(stats.body.places.total, 1);
  assert.equal(stats.body.places.v2, 1);
  assert.equal(stats.body.places.v1, 0);
  assert.ok(stats.body.traffic.writes >= 1);
  assert.ok(stats.body.traffic.reads >= 1);
  assert.equal(stats.body.traffic.conflicts, 0);
});

test('deleting the account removes its rows with the rest of the storage', async () => {
  const harnessed = harness();
  const token = await login(harnessed);
  await sync(harnessed, token, { since: 0, rows: [row(keyA)] });

  const removed = await read(
    await harnessed.vault.fetch(
      request('/admin-delete', { body: {}, headers: { 'x-admin-secret': ADMIN_SECRET } })
    )
  );

  assert.equal(removed.status, 200);
  assert.equal(harnessed.storage.raw.has('account'), false);
  assert.equal(new RowStore(harnessed.storage.sql).count(), 0);
});
