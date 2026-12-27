/**
 * The capture policy — the one place that decides what the extension may keep.
 *
 * The defaults are the promise: every visit is a candidate, nothing is gated, and collection is off until the
 * vault hands over a policy that says otherwise. Every field a stored or received object can carry is re-derived
 * here, so a hand-edited `chrome.storage` value cannot widen what is kept.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_POLICY, canonicalUrl, normalizePolicy } from '../extension/policy.js';

test('the default captures every visit and carries no cap or recording rule', () => {
  assert.equal(DEFAULT_POLICY.enabled, false);
  assert.equal(DEFAULT_POLICY.includeIncognito, false);
  assert.equal(DEFAULT_POLICY.retentionDays, 365);
  for (const gone of ['levels', 'dailyCap', 'maxEntries', 'minVisits', 'exclude']) {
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
  assert.deepEqual(Object.keys(policy).sort(), ['enabled', 'includeIncognito', 'pausedUntil', 'retentionDays']);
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
