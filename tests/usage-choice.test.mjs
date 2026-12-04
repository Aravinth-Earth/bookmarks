/**
 * The client-side choice: no consent means no request, basics send a bucket, detail sends the
 * exact count, and the daily throttle does not become a second request.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  optOutUsage,
  sendUsage,
  setUsageTier,
  usageBucket,
  usageConsent,
  usageTier
} from '../public/usage.js';

function localStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key)
  };
}

test('a choice is stored per installation, and an install id exists only after sharing', async () => {
  const store = localStorage();
  globalThis.window = { localStorage: store };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, configurable: true });

  assert.equal(usageTier(), null);
  setUsageTier('off');
  assert.equal(usageTier(), 'off');
  assert.equal(store.getItem('bookmarks-usage-install'), null, 'private means no id');

  setUsageTier('basic');
  assert.equal(usageTier(), 'basic');
  assert.match(store.getItem('bookmarks-usage-install'), /^[A-Za-z0-9_-]{22}$/);

  setUsageTier('off');
  assert.equal(store.getItem('bookmarks-usage-install'), null);
  assert.equal(usageConsent().tier, 'off');
});

test('basics send a bucket, detail sends the exact count, and no account id is present', async () => {
  const store = localStorage();
  globalThis.window = { localStorage: store };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, configurable: true });
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  };

  setUsageTier('basic');
  await sendUsage({ event: 'open', app: '0.1.0', kdf: 'argon2id', count: 137, sync: true, force: true });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].bucket, '51-200');
  assert.equal(sent[0].bookmarks, undefined);
  assert.equal(sent[0].platform, 'mobile');
  assert.equal(sent[0].format, 'argon2id-v1');
  assert.equal(sent[0].tier, 'basic');
  assert.equal(JSON.stringify(sent[0]).includes('account'), false);
  assert.equal(JSON.stringify(sent[0]).includes('example.com'), false);

  setUsageTier('detail');
  await sendUsage({ event: 'open', app: '0.1.0', kdf: 'argon2id', count: 137, sync: true, force: true });
  assert.equal(sent[1].bookmarks, 137);
  assert.equal(sent[1].tier, 'detail');
});

test('the daily open is sent once, and an opt-out sends delete before clearing the id', async () => {
  const store = localStorage();
  globalThis.window = { localStorage: store };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, configurable: true });
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  };

  setUsageTier('basic');
  await sendUsage({ event: 'open', app: '0.1.0', kdf: 'argon2id', count: 4, sync: false, force: true });
  await sendUsage({ event: 'open', app: '0.1.0', kdf: 'argon2id', count: 4, sync: false });
  assert.equal(sent.length, 1, 'the second open on the same day is skipped');

  await optOutUsage({ app: '0.1.0', kdf: 'argon2id', count: 4, sync: false });
  assert.equal(sent.at(-1).event, 'delete');
  assert.equal(usageTier(), 'off');
  assert.equal(store.getItem('bookmarks-usage-install'), null);
});

test('the bucket boundaries are the ones the server documents', () => {
  assert.equal(usageBucket(0), '0');
  assert.equal(usageBucket(1), '1-10');
  assert.equal(usageBucket(10), '1-10');
  assert.equal(usageBucket(11), '11-50');
  assert.equal(usageBucket(51), '51-200');
  assert.equal(usageBucket(201), '201-500');
  assert.equal(usageBucket(501), '500+');
});
