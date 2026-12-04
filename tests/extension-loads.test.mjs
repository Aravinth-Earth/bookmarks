/** The same page finishing twice is one visit; a later reload is another. */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SAME_LOAD_MS, sameLoad } from '../extension/loads.js';

test('a duplicate complete event inside the window is the same load', () => {
  const at = 1_700_000_000_000;
  assert.equal(sameLoad({ url: 'https://github.com/a', at }, { url: 'https://github.com/a', now: at + 40 }), true);
  assert.equal(sameLoad({ url: 'https://github.com/a', at }, { url: 'https://github.com/a', now: at + SAME_LOAD_MS - 1 }), true);
});

test('a later reload, another address, or no history is a new visit', () => {
  const at = 1_700_000_000_000;
  assert.equal(sameLoad({ url: 'https://github.com/a', at }, { url: 'https://github.com/a', now: at + SAME_LOAD_MS }), false);
  assert.equal(sameLoad({ url: 'https://github.com/a', at }, { url: 'https://github.com/b', now: at + 10 }), false);
  assert.equal(sameLoad(null, { url: 'https://github.com/a', now: at }), false);
  /* A clock that moved backwards does not make a visit free. */
  assert.equal(sameLoad({ url: 'https://github.com/a', at }, { url: 'https://github.com/a', now: at - 5 }), false);
});
