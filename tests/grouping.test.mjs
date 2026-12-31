import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OVERFLOW_SHOWN,
  OVERFLOW_ABOVE,
  pageLabel,
  hostLabel,
  foldAddresses
} from '../public/grouping.js';

test('constants', () => {
  assert.equal(OVERFLOW_SHOWN, 6);
  assert.equal(OVERFLOW_ABOVE, 8);
});

test('pageLabel relative labels', () => {
  assert.equal(pageLabel('https://example.com/3/library/json.html'), '/3/library/json.html');
  assert.equal(pageLabel('https://example.com/watch?v=dQw4w9WgXcQ'), '/watch?v=dQw4w9WgXcQ');
  assert.equal(pageLabel('https://example.com/about/'), '/about');
  assert.equal(pageLabel('https://example.com/'), '/');
});

test('hostLabel trailing dot', () => {
  assert.equal(hostLabel('developer.mozilla.org', 'mozilla.org'), 'developer.');
  assert.equal(hostLabel('a.b.example.com', 'example.com'), 'a.b.');
});

test('trailing slash trim and decode', () => {
  assert.equal(pageLabel('https://example.com/x%20y/'), '/x y');
});

test('mozilla ordering', () => {
  const items = [
    { url: 'https://www.mozilla.org/', visits: 5 },
    { url: 'https://www.mozilla.org/firefox/', visits: 2 },
    { url: 'https://developer.mozilla.org/docs', visits: 3 },
    { url: 'https://mozilla.org/', visits: 1 }
  ];
  const rows = foldAddresses(items, { mode: 'pages' });
  assert.equal(rows[0].kind, 'site');
  assert.equal(rows[0].key, 'mozilla.org');
  // direct pages before subdomain host
  assert.equal(rows[1].kind, 'page');
  assert.ok(rows.some((r) => r.kind === 'host' && r.key === 'developer.mozilla.org'));
});

test('bare domain direct not host row', () => {
  const items = [{ url: 'https://kaviya.in/shop', visits: 1 }];
  const rows = foldAddresses(items, { mode: 'pages' });
  assert.deepEqual(rows.map((r) => r.kind), ['site', 'page']);
  assert.equal(rows[1].depth, 1);
});

test('query filter', () => {
  const items = [
    { url: 'https://example.com/foo', visits: 1 },
    { url: 'https://other.com/bar', visits: 1 }
  ];
  const rows = foldAddresses(items, { mode: 'pages', query: 'foo' });
  assert.equal(rows.length, 2); // site + page
  assert.equal(rows[0].key, 'example.com');
});

test('modes', () => {
  const items = [
    { url: 'https://example.com/', visits: 2 },
    { url: 'https://sub.example.com/x', visits: 1 }
  ];
  const domains = foldAddresses(items, { mode: 'domains' });
  assert.deepEqual(domains.map((r) => r.kind), ['site']);
  const hosts = foldAddresses(items, { mode: 'hosts' });
  assert.deepEqual(hosts.map((r) => r.kind), ['site', 'host']);
  const pages = foldAddresses(items, { mode: 'pages' });
  assert.ok(pages.some((r) => r.kind === 'page'));
});

test('orders', () => {
  const items = [
    { url: 'https://example.com/a', visits: 1, lastSeenAt: 10 },
    { url: 'https://example.com/b', visits: 5, lastSeenAt: 5 }
  ];
  const byVisits = foldAddresses(items, { mode: 'pages', order: 'visits' });
  assert.equal(byVisits[1].key, 'https://example.com/b');
  const byName = foldAddresses(items, { mode: 'pages', order: 'name' });
  assert.equal(byName[1].key, 'https://example.com/a');
});

test('overflow boundary', () => {
  const make = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://example.com/p${i}`, visits: n - i }));
  let rows = foldAddresses(make(8), { mode: 'pages' });
  assert.equal(rows.filter((r) => r.kind === 'page').length, 8);
  assert.equal(rows.filter((r) => r.kind === 'more').length, 0);
  rows = foldAddresses(make(9), { mode: 'pages' });
  assert.equal(rows.filter((r) => r.kind === 'page').length, 6);
  const more = rows.find((r) => r.kind === 'more');
  assert.equal(more.hidden, 3);
  // expanded
  const exp = foldAddresses(make(9), { mode: 'pages', expanded: ['site:example.com'] });
  assert.equal(exp.filter((r) => r.kind === 'page').length, 9);
  assert.ok(exp.find((r) => r.kind === 'less'));
});

test('root page rule', () => {
  const single = foldAddresses([{ url: 'https://example.com/', visits: 1 }], { mode: 'pages' });
  assert.deepEqual(single.map((r) => r.kind), ['site']);
  assert.equal(single[0].isParent, false);
  const multi = foldAddresses([
    { url: 'https://example.com/', visits: 1 },
    { url: 'https://example.com/about', visits: 1 }
  ], { mode: 'pages' });
  assert.ok(multi.some((r) => r.kind === 'page' && r.url === 'https://example.com/'));
});

test('duplicate url merge', () => {
  const rows = foldAddresses([
    { url: 'https://example.com/x', visits: 2, lastSeenAt: 10 },
    { url: 'https://example.com/x', visits: 3, lastSeenAt: '1970-01-01T00:00:00.015Z' }
  ], { mode: 'pages' });
  const page = rows.find((r) => r.kind === 'page');
  assert.equal(page.visits, 5);
  assert.equal(page.lastSeenAt, 15);
});

test('zero visits kept', () => {
  const rows = foldAddresses([{ url: 'https://example.com/x', visits: 0 }], { mode: 'pages' });
  assert.ok(rows.some((r) => r.kind === 'page'));
});

test('domain with only subdomain', () => {
  const rows = foldAddresses([{ url: 'https://blog.example.com/post', visits: 1 }], { mode: 'pages' });
  assert.equal(rows[0].key, 'example.com');
  assert.equal(rows[0].isParent, true);
  assert.ok(rows.some((r) => r.kind === 'host' && r.key === 'blog.example.com'));
});

test('127.0.0.1', () => {
  const rows = foldAddresses([{ url: 'https://127.0.0.1/x', visits: 1 }], { mode: 'pages' });
  assert.equal(rows[0].key, '127.0.0.1');
});

test('aliases', () => {
  const items = [{ url: 'https://example.com/x', visits: 1 }];
  assert.deepEqual(foldAddresses(items, { mode: 'grouped' }), foldAddresses(items, { mode: 'pages' }));
  assert.deepEqual(foldAddresses(items, { mode: 'addresses' }), foldAddresses(items, { mode: 'pages' }));
});

test('unknown mode becomes pages', () => {
  const items = [{ url: 'https://example.com/x', visits: 1 }];
  assert.deepEqual(foldAddresses(items, { mode: 'nope' }), foldAddresses(items, { mode: 'pages' }));
});
