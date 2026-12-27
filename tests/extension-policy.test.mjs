/**
 * The capture policy — the one place that decides what the extension may keep.
 *
 * The defaults are the promise: every visit is a candidate, nothing is gated, and collection is off until the
 * vault hands over a policy that says otherwise. Every field a stored or received object can carry is re-derived
 * here, so a hand-edited `chrome.storage` value cannot widen what is kept.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_POLICY,
  canonicalUrl,
  isExcluded,
  normalizeExclude,
  normalizePolicy
} from '../extension/policy.js';

test('the default captures every visit and carries no cap or recording rule', () => {
  assert.equal(DEFAULT_POLICY.enabled, false);
  assert.equal(DEFAULT_POLICY.includeIncognito, false);
  assert.equal(DEFAULT_POLICY.retentionDays, 365);
  assert.deepEqual(DEFAULT_POLICY.exclude, []);
  for (const gone of ['levels', 'dailyCap', 'maxEntries', 'minVisits']) {
    assert.equal(gone in DEFAULT_POLICY, false, `${gone} is gone`);
  }
});

test('a URL is stored whole, without its fragment, and never with another scheme', () => {
  assert.equal(canonicalUrl('https://example.com/a?b=1#part'), 'https://example.com/a?b=1');
  assert.equal(canonicalUrl('HTTP://Example.COM/x'), 'http://example.com/x');
  assert.equal(canonicalUrl('  https://example.com  '), 'https://example.com/');
  assert.equal(canonicalUrl('javascript:alert(1)'), null);
  assert.equal(canonicalUrl('chtelegram://x'), null);
  assert.equal(canonicalUrl('intranet'), null);
  assert.equal(canonicalUrl(''), null);
  assert.equal(canonicalUrl(null), null);
});

test('a policy is clamped, never trusted, and never silently enables collection', () => {
  assert.equal(normalizePolicy({}).enabled, false);
  assert.equal(normalizePolicy({ enabled: 'yes' }).enabled, false);
  assert.equal(normalizePolicy({ enabled: true }).enabled, true);
  assert.equal(normalizePolicy(null).enabled, false);
  assert.equal(normalizePolicy({ pausedUntil: 'x' }).pausedUntil, 0);
  assert.equal(normalizePolicy({ retentionDays: 0 }).retentionDays, 0);
  assert.equal(normalizePolicy({ retentionDays: 'x' }).retentionDays, 365);
  assert.equal(normalizePolicy({ retentionDays: -5 }).retentionDays, 365);
});

test('unknown fields — recording rules and caps — are dropped, not carried forward', () => {
  const policy = normalizePolicy({
    levels: [{ site: 'youtube.com', level: 'host' }],
    maxEntries: 100,
    dailyCap: 5
  });
  assert.deepEqual(Object.keys(policy).sort(), ['enabled', 'exclude', 'includeIncognito', 'pausedUntil', 'retentionDays']);
});

test('an exclusion names a scope, and a malformed one is dropped rather than widened', () => {
  assert.deepEqual(normalizeExclude({ scope: 'host', value: 'Bank.Example' }), {
    scope: 'host',
    value: 'bank.example'
  });
  assert.deepEqual(normalizeExclude({ scope: 'site', value: 'bank.example' }), {
    scope: 'site',
    value: 'bank.example'
  });
  assert.deepEqual(
    normalizeExclude({ scope: 'subdomain', value: 'bank.example' }),
    { scope: 'site', value: 'bank.example' },
    'the word a policy used before scopes were named is read as the word now'
  );
  assert.deepEqual(normalizeExclude({ scope: 'path', value: 'bank.example/account' }), {
    scope: 'path',
    value: 'bank.example/account'
  });
  assert.equal(normalizeExclude({ scope: 'regex', value: '.*' }), null);
  assert.equal(normalizeExclude({ scope: 'host', value: '' }), null);
  assert.equal(normalizeExclude(null), null);
});

test('a site exclusion covers its subdomains, a host exclusion covers exactly one hostname', () => {
  const exclude = normalizePolicy({
    exclude: [
      { scope: 'site', value: 'bank.example' },
      { scope: 'host', value: 'mail.example' }
    ]
  }).exclude;

  assert.equal(isExcluded('https://bank.example/x', exclude), true);
  assert.equal(isExcluded('https://secure.bank.example/x', exclude), true);
  assert.equal(isExcluded('https://notbank.example/x', exclude), false);

  assert.equal(isExcluded('https://mail.example/inbox', exclude), true);
  assert.equal(isExcluded('https://eu.mail.example/inbox', exclude), false);
});

test('a path written with a trailing slash excludes its children too', () => {
  /* A page visited as `/orders/` produced a rule that only covered that exact URL, while `/orders` covered its
     children: the same segment, two answers, and the slash is not something the person chose. */
  const exclude = normalizePolicy({ exclude: [{ scope: 'path', value: 'shop.example/orders/' }] }).exclude;
  assert.equal(exclude[0].value, 'shop.example/orders');
  assert.equal(isExcluded('https://shop.example/orders/', exclude), true);
  assert.equal(isExcluded('https://shop.example/orders/42', exclude), true);
  assert.equal(isExcluded('https://shop.example/orders-old', exclude), false);
});

test('a path exclusion covers whole segments, never a prefix that only looks similar', () => {
  const exclude = normalizePolicy({ exclude: [{ scope: 'path', value: 'shop.example/orders' }] }).exclude;

  assert.equal(isExcluded('https://shop.example/orders', exclude), true);
  assert.equal(isExcluded('https://shop.example/orders/42?x=1', exclude), true);
  assert.equal(isExcluded('http://shop.example/orders', exclude), true, 'the scheme is not part of the match');
  assert.equal(isExcluded('https://shop.example/orders-old', exclude), false);
  assert.equal(isExcluded('https://shop.example/cart', exclude), false);
  assert.equal(isExcluded('https://sub.shop.example/orders', exclude), false);
});

test('a page the extension cannot read is not captured at all', () => {
  assert.equal(isExcluded('chrome://settings', []), true);
  assert.equal(isExcluded('not a url', []), true);
});

test('a path exclusion keeps the case of the path and lowers only the host', () => {
  assert.deepEqual(normalizeExclude({ scope: 'path', value: 'shop.example/Orders' }), {
    scope: 'path',
    value: 'shop.example/Orders'
  });
  const exclude = normalizePolicy({ exclude: [{ scope: 'path', value: 'Shop.Example/Orders' }] }).exclude;
  assert.equal(isExcluded('https://shop.example/Orders/42', exclude), true);
  assert.equal(isExcluded('https://shop.example/orders/42', exclude), false, 'two paths, two pages');
});

test('an exclusion pasted from a URL loses its port and keeps its host', () => {
  const exclude = normalizePolicy({
    exclude: [{ scope: 'host', value: 'https://bank.example:8443/login' }]
  }).exclude;
  assert.deepEqual(exclude, [{ scope: 'host', value: 'bank.example' }]);
  assert.equal(isExcluded('https://bank.example/x', exclude), true);
});

test('the same exclusion written twice is stored once', () => {
  const policy = normalizePolicy({
    exclude: [
      { scope: 'site', value: 'bank.example' },
      { scope: 'subdomain', value: 'BANK.example' },
      { scope: 'host', value: 'bank.example' }
    ]
  });
  assert.deepEqual(policy.exclude, [
    { scope: 'site', value: 'bank.example' },
    { scope: 'host', value: 'bank.example' }
  ]);
});

test('credentials and secret parameters are stripped before the address is stored', () => {
  assert.equal(
    canonicalUrl('https://user:pw@bank.example/login?token=SECRET&user=42#/accounts'),
    'https://bank.example/login?user=42'
  );
  assert.equal(
    canonicalUrl('https://example.com/reset?code=abc&state=xyz&next=/home'),
    'https://example.com/reset?next=%2Fhome'
  );
  /* A presigned link is a credential in the query string, and the name a provider gives it is prefixed. */
  assert.equal(
    canonicalUrl('https://bucket.example/x?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA&part=2'),
    'https://bucket.example/x?part=2'
  );
  assert.equal(
    canonicalUrl('https://shop.example/search?q=books&page=2'),
    'https://shop.example/search?q=books&page=2',
    'a query that names no secret is left alone'
  );
});

test('the policy has no field that measures time', () => {
  assert.equal('minOpenMs' in normalizePolicy({}), false);
});
