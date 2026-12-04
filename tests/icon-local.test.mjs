/**
 * The list is sealed; the pictures are not.
 *
 * A favicon is public material and a few kilobytes each, so carrying them inside the vault encrypted every save with
 * bytes the server was asked to hold for a picture the device can fetch again. These are the two halves of the rule:
 * what a save seals, and what a load puts back.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { applyIcons, localIconsOf, stripIcons } from '../public/icon-local.js';

const ICON = 'data:image/png;base64,AAAA';
const OTHER = 'data:image/png;base64,BBBB';

const document = () => ({
  schema: 1,
  bookmarks: [
    { id: 'a', url: 'https://example.com/', hostname: 'example.com', name: 'Example', icon: ICON, updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'b', url: 'https://no-icon.example/', hostname: 'no-icon.example', name: 'No icon', icon: null, updatedAt: '2026-01-01T00:00:00.000Z' }
  ],
  collectedIcons: { 'news.example': OTHER },
  iconTries: { abc: 1 },
  prefs: { sync: false },
  tombstones: [],
  activity: []
});

test('a save seals the list and no picture', () => {
  const sealed = stripIcons(document());

  assert.equal(sealed.bookmarks[0].icon, null, 'the bookmark keeps its place, not its picture');
  assert.deepEqual(sealed.collectedIcons, {});
  assert.deepEqual(sealed.iconTries, {});
  assert.equal(sealed.bookmarks[0].name, 'Example', 'everything else crosses unchanged');
  assert.equal(sealed.prefs.sync, false);

  /* The caller still holds the document it renders: stripping does not mutate it. */
  assert.equal(document().bookmarks[0].icon, ICON);
});

test('a load puts this device’s pictures back, by hostname', () => {
  const sealed = stripIcons(document());
  const back = applyIcons(sealed, {
    icons: { 'example.com': ICON, 'unused.example': OTHER },
    collected: { 'news.example': OTHER },
    tries: { abc: 1 }
  });

  assert.equal(back.bookmarks[0].icon, ICON);
  assert.equal(back.bookmarks[1].icon, null, 'a host with no picture keeps its lettered tile');
  assert.deepEqual(back.collectedIcons, { 'news.example': OTHER });
  assert.deepEqual(back.iconTries, { abc: 1 });
});

test('the pictures a document holds are collected once, by hostname', () => {
  const held = localIconsOf(document());

  assert.deepEqual(held.icons, { 'example.com': ICON });
  assert.deepEqual(held.collected, { 'news.example': OTHER });
  assert.deepEqual(held.tries, { abc: 1 });
});

test('a vault written by an older build keeps its pictures through one save', () => {
  /* The old document still carries them; the load shows them, and the next save seals the stripped copy. */
  const old = document();
  const shown = applyIcons(old, { icons: {}, collected: {}, tries: {} });
  assert.equal(shown.bookmarks[0].icon, ICON, 'an icon already in the document survives the merge');
  assert.equal(stripIcons(shown).bookmarks[0].icon, null);
});
