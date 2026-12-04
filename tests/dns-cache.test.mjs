import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DNS_CACHE_MAX,
  DNS_TTL_MS,
  cachedVerdict,
  cachedVerdictCount,
  forgetVerdicts,
  rememberVerdict
} from '../src/dns-cache.js';

test('a verdict is reused inside its minute and forgotten after it', () => {
  forgetVerdicts();
  const now = 1_000_000;
  rememberVerdict('example.com', true, now);

  assert.equal(cachedVerdict('example.com', now + 1), true, 'the verdict is inside its window');
  assert.equal(cachedVerdict('example.com', now + DNS_TTL_MS + 1), null, 'a minute later it is gone');
});

test('the table forgets its oldest host rather than growing without a bound', () => {
  forgetVerdicts();
  const now = 2_000_000;

  /* One more distinct host than the cap: the first insertion must be the one that goes. */
  for (let i = 0; i <= DNS_CACHE_MAX; i += 1) rememberVerdict(`h${i}.example`, i % 2 === 0, now);

  assert.equal(cachedVerdictCount(), DNS_CACHE_MAX, 'the table stops at its cap');
  assert.equal(cachedVerdict('h0.example', now + 1), null, 'the oldest insertion was evicted');
  assert.equal(cachedVerdict(`h${DNS_CACHE_MAX}.example`, now + 1), DNS_CACHE_MAX % 2 === 0, 'the newest is kept');
});

test('an expired entry is dropped before a new one is written', () => {
  forgetVerdicts();
  const now = 3_000_000;
  rememberVerdict('old.example', true, now);
  rememberVerdict('new.example', false, now + DNS_TTL_MS + 1);

  assert.equal(cachedVerdictCount(), 1, 'the expired entry made room');
  assert.equal(cachedVerdict('new.example', now + DNS_TTL_MS + 2), false);
});
