/**
 * Every seal carries the list and nothing of the device.
 *
 * A local save stripped the pictures and the log; a push sealed the document on screen instead, so the next sync put
 * 64 KB back on a vault that had just saved 5 KB. One function now holds the rule and both callers use it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { documentForSeal } from '../public/sealed-copy.js';

const ICON = 'data:image/png;base64,AAAA';

const document = () => ({
  schema: 1,
  bookmarks: [{ id: 'a', url: 'https://a.example/', hostname: 'a.example', name: 'A', icon: ICON, updatedAt: '2026-01-01T00:00:00.000Z' }],
  collectedIcons: { 'news.example': ICON },
  iconTries: { abc: 1 },
  activity: [{ id: 'x', at: '2026-01-01T00:00:00.000Z', cause: 'click' }],
  prefs: { sync: true }
});

test('a sealed copy carries the list, not the device', () => {
  const sealed = documentForSeal(document());

  assert.equal(sealed.bookmarks[0].icon, null);
  assert.deepEqual(sealed.collectedIcons, {});
  assert.deepEqual(sealed.iconTries, {});
  assert.deepEqual(sealed.activity, []);
  assert.equal(sealed.bookmarks[0].name, 'A', 'the list itself crosses');
  assert.equal(sealed.prefs.sync, true, 'and so do the preferences that travel with it');
  assert.equal(document().bookmarks[0].icon, ICON, 'the document on screen is untouched');
});

test('the push path and the save path seal the same shape', () => {
  /* The source guard is the point: a second seal written without this call is how the sizes drifted apart. */
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.equal(
    (app.match(/documentForSeal\(state\.document\)/g) ?? []).length,
    4,
    'the save, the push, the plain export and the sync content comparison all use the sealed shape'
  );
  assert.doesNotMatch(app, /sealVault\(state\.key, state\.document/, 'nothing seals the document on screen');
});
