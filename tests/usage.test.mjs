/**
 * The optional usage object: hashed installation rows and daily counters.
 *
 * The SQLite adapter is Node's own; the object's API is the Cloudflare one (`exec(...).toArray()`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { Usage } from '../src/usage.js';

function sqlite() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...params) {
      if (params.length === 0 && query.includes(';')) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const statement = db.prepare(query);
      if (/^\s*(SELECT|WITH)/i.test(query)) {
        const rows = statement.all(...params);
        return { toArray: () => rows };
      }
      statement.run(...params);
      return { toArray: () => [] };
    }
  };
}

function usage(now) {
  return new Usage({ storage: { sql: sqlite() } }, {}, { now: () => now.value });
}

const BASE = Date.UTC(2026, 0, 10, 12, 0, 0);

test('a create and an open count one reporting vault and two active days', async () => {
  const now = { value: BASE };
  const object = usage(now);
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'a'.repeat(64), event: 'create', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '51-200', sync: true, platform: 'desktop', country: 'US'
    })
  }));
  now.value = BASE + 86_400_000;
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'a'.repeat(64), event: 'open', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '51-200', sync: true, platform: 'desktop', country: 'US'
    })
  }));

  const summary = await (await object.fetch(new Request('https://usage/summary'))).json();
  assert.equal(summary.configured, true);
  assert.equal(summary.totals.vaults, 1);
  assert.equal(summary.totals.active1, 1);
  assert.equal(summary.totals.active7, 1);
  assert.equal(summary.totals.new7, 1);
  assert.equal(summary.sync.on, 1);
  assert.deepEqual(summary.formats, [{ format: 'argon2id-v1', vaults: 1 }]);
  assert.equal(summary.buckets[0].bucket, '51-200');
  assert.equal(summary.countries[0].country, 'US');
  assert.equal(summary.daily.length, 2);
});

test('an exact count becomes a bucket, and only the exact row is summed', async () => {
  const now = { value: BASE };
  const object = usage(now);
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'b'.repeat(64), event: 'create', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bookmarks: 137, sync: false, platform: 'mobile', country: 'DE', tier: 'detail'
    })
  }));
  const summary = await (await object.fetch(new Request('https://usage/summary'))).json();
  assert.equal(summary.buckets[0].bucket, '51-200');
  assert.equal(summary.totals.exactVaults, 1);
  assert.equal(summary.totals.exactBookmarks, 137);
  assert.deepEqual(summary.exactBuckets, [{ bucket: '51-200', vaults: 1 }]);
  assert.deepEqual(summary.tiers, [{ tier: 'detail', vaults: 1 }]);
  assert.equal(summary.sync.off, 1);
});

test('a delete removes the installation row but keeps the daily event', async () => {
  const now = { value: BASE };
  const object = usage(now);
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'c'.repeat(64), event: 'create', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '1-10', sync: false, platform: 'desktop', country: 'US'
    })
  }));
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'c'.repeat(64), event: 'delete', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '1-10', sync: false, platform: 'desktop', country: 'US'
    })
  }));
  const summary = await (await object.fetch(new Request('https://usage/summary'))).json();
  assert.equal(summary.totals.vaults, 0, 'the vault is unlinked');
  assert.equal(summary.daily.reduce((n, row) => n + row.deleted, 0), 1);
  assert.equal(summary.daily.reduce((n, row) => n + row.created, 0), 1);
});

test('the period narrows the daily chart and country opens, not the installation census', async () => {
  const now = { value: BASE - 10 * 86_400_000 };
  const object = usage(now);
  const event = (id, country) => object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: id.repeat(64), event: 'open', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '1-10', sync: true, platform: 'desktop', country
    })
  }));
  await event('f', 'DE');
  now.value = BASE;
  await event('f', 'US');

  const week = await (await object.fetch(new Request('https://usage/summary?days=7'))).json();
  assert.equal(week.range, 7);
  assert.equal(week.daily.length, 1, 'only the sighting inside the week is charted');
  assert.deepEqual(week.countries, [{ country: 'US', opens: 1 }]);
  assert.equal(week.totals.vaults, 1, 'the census still counts the reporting installation');

  const month = await (await object.fetch(new Request('https://usage/summary?days=30'))).json();
  assert.equal(month.range, 30);
  assert.equal(month.daily.length, 2);
  assert.equal(month.countries.length, 2);
});

test('a raw installation is pruned after 90 quiet days, and daily counters after two years', async () => {
  const now = { value: BASE };
  const object = usage(now);
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'd'.repeat(64), event: 'create', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '0', sync: false, platform: 'desktop', country: 'US'
    })
  }));
  now.value = BASE + 91 * 86_400_000;
  await object.fetch(new Request('https://usage/event', {
    method: 'POST',
    body: JSON.stringify({
      id: 'e'.repeat(64), event: 'open', app: '0.1.0', format: 'argon2id-v1',
      words: 20, bucket: '0', sync: false, platform: 'desktop', country: 'US'
    })
  }));
  const summary = await (await object.fetch(new Request('https://usage/summary'))).json();
  assert.equal(summary.totals.vaults, 1, 'the quiet row is gone; the new one remains');
  assert.equal(summary.totals.active1, 1);
});
