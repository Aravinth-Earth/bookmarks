/**
 * The page's handle on the extension, and the one thing that makes it optional: a reply that never comes.
 *
 * The window is a fake, so these run in `node --test` with no browser and no extension installed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { BRIDGE_SOURCE, BRIDGE_VERSION, LEGACY_BRIDGE_VERSION, PAGE_SOURCE, createBridge, isLegacySnapshot, isSnapshot } from '../public/collector.js';

function fakeWindow() {
  const listeners = new Set();
  const posted = [];
  const host = {
    location: { origin: 'https://bookmarks.332321.xyz' },
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener);
    },
    postMessage(data) {
      posted.push(data);
    }
  };
  return {
    host,
    posted,
    deliver(data, source = host) {
      for (const listener of listeners) listener({ source, data });
    }
  };
}

const answer = (id, reply) => ({ source: BRIDGE_SOURCE, version: BRIDGE_VERSION, id, reply });
const snapshot = {
  ok: true,
  version: BRIDGE_VERSION,
  policy: { enabled: true },
  visits: [{ url: 'https://a.example/', visitedMs: 1 }],
  legacy: []
};

test('backup and restore use their own bridge messages', async () => {
  const { host, posted, deliver } = fakeWindow();
  const bridge = createBridge({ window: host });

  const backup = bridge.backup();
  assert.equal(posted[0].type, 'backup');
  const rows = snapshot.visits;
  deliver(answer(posted[0].id, { ok: true, items: rows }));
  assert.deepEqual(await backup, { ok: true, items: rows });

  const restore = bridge.restore(rows);
  assert.equal(posted[1].type, 'restore');
  assert.deepEqual(posted[1].payload, rows);
  deliver(answer(posted[1].id, { ok: true, counts: { added: 1, merged: 0, skipped: 0 } }));
  assert.deepEqual(await restore, { ok: true, counts: { added: 1, merged: 0, skipped: 0 } });
});

test('ack posts its own bridge message with the sequence list', async () => {
  const { host, posted, deliver } = fakeWindow();
  const bridge = createBridge({ window: host });

  const pending = bridge.ack([1, 2]);
  assert.equal(posted[0].type, 'ack');
  assert.deepEqual(posted[0].payload, [1, 2]);
  deliver(answer(posted[0].id, { ok: true, removed: 2 }));
  assert.deepEqual(await pending, { ok: true, removed: 2 });
});

test('a request is answered by whatever the extension replies with', async () => {
  const { host, posted, deliver } = fakeWindow();
  const bridge = createBridge({ window: host });

  const pending = bridge.request();
  assert.equal(posted.length, 2, 'the current request and a read-only legacy-version request');
  assert.equal(posted[0].source, PAGE_SOURCE);
  assert.equal(posted[0].type, 'request');
  assert.equal(posted[0].version, BRIDGE_VERSION);
  assert.equal(posted[1].version, LEGACY_BRIDGE_VERSION, 'an older extension answers only this shape');
  assert.equal(posted[1].id, posted[0].id);

  deliver(answer(posted[0].id, snapshot));
  assert.deepEqual(await pending, snapshot);
});

test('an older extension snapshot is read as legacy counts and still marks the extension out of date', async () => {
  const { host, posted, deliver } = fakeWindow();
  const bridge = createBridge({ window: host, timeout: 120 });

  const pending = bridge.request();
  const legacyItems = [{ url: 'https://a.example/', visits: 4, firstSeenAt: '2024-01-01T00:00:00.000Z' }];
  deliver({
    source: BRIDGE_SOURCE,
    version: LEGACY_BRIDGE_VERSION,
    id: posted[1].id,
    reply: { ok: true, version: LEGACY_BRIDGE_VERSION, policy: { enabled: true }, items: legacyItems }
  });
  const reply = await pending;
  assert.deepEqual(reply.items, legacyItems);
  assert.equal(isSnapshot(reply), false, 'it is not a visit snapshot');
  assert.equal(isLegacySnapshot(reply), true, 'it is an older snapshot');
  assert.equal(bridge.outdated(), true, 'and the extension is still named out of date');
});

test('no answer is null, not a hang and not an exception', async () => {
  const { host } = fakeWindow();
  const bridge = createBridge({ window: host, timeout: 10 });
  assert.equal(await bridge.request(), null);
});

test('a message from another window, or another version, is ignored', async () => {
  const { host, posted, deliver } = fakeWindow();
  const bridge = createBridge({ window: host, timeout: 10 });

  const pending = bridge.request();
  deliver(answer(posted[0].id, snapshot), { not: 'us' });
  deliver({ ...answer(posted[0].id, snapshot), version: BRIDGE_VERSION + 1 });
  deliver({ source: 'somebody-else', version: BRIDGE_VERSION, id: posted[0].id, reply: snapshot });

  assert.equal(await pending, null);
});

test('a change the extension reports reaches every listener', () => {
  const { host, deliver } = fakeWindow();
  const bridge = createBridge({ window: host });
  const seen = [];
  const off = bridge.onChange((change) => seen.push(change));

  deliver({ source: BRIDGE_SOURCE, version: BRIDGE_VERSION, changed: { count: 4 } });
  assert.deepEqual(seen, [{ count: 4 }]);

  off();
  deliver({ source: BRIDGE_SOURCE, version: BRIDGE_VERSION, changed: { count: 5 } });
  assert.equal(seen.length, 1);
});

test('a reply is used only when it is actually a snapshot', () => {
  assert.equal(isSnapshot(snapshot), true);
  assert.equal(isSnapshot(null), false);
  assert.equal(isSnapshot({ error: 'refused' }), false);
  assert.equal(isSnapshot({ ok: true, policy: {}, visits: 'nope' }), false);
  assert.equal(isSnapshot({ ok: true, policy: {}, items: [] }), false, 'an old snapshot shape is not one');
});

test('an answer that arrives after the wait asks again instead of being dropped', async () => {
  const { host, deliver, posted } = fakeWindow();
  const bridge = createBridge({ window: host, timeout: 20 });
  const changes = [];
  bridge.onChange((why) => changes.push(why));

  const first = bridge.request();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(await first, null, 'the wait gave up');

  /* The extension answers late: it is awake, just slower than the timeout. */
  deliver(answer(posted[0].id, snapshot));
  assert.deepEqual(changes, ['late-reply'], 'the page is told to read again');
  bridge.close();
});

test('an extension speaking another version is out of date, not absent', async () => {
  const { host, posted, deliver } = fakeWindow();
  const bridge = createBridge({ window: host, timeout: 20 });

  const pending = bridge.request();
  deliver({ source: BRIDGE_SOURCE, version: BRIDGE_VERSION + 1, id: posted[0].id, reply: snapshot });
  assert.equal(await pending, null, 'the reply is not read, and nothing hangs');
  assert.equal(bridge.outdated(), true, 'the page knows something answered');

  const again = bridge.request();
  deliver(answer(posted[2].id, snapshot));
  assert.deepEqual(await again, snapshot);
  assert.equal(bridge.outdated(), false, 'a reply this page understands clears it');
});
