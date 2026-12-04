/**
 * The log is the device's; the counts are the vault's.
 *
 * A line per count change used to be sealed and synced with the document — the largest thing in a small vault — for an
 * explanation only the person in front of that device reads. These are the three halves of the rule: what is merged,
 * what a save seals, and what a load draws.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { activityFor, mergeActivity, stripActivity } from '../public/activity-local.js';

const line = (id, at, extra = {}) => ({ id, at, cause: 'click', bookmarkId: 'b', before: 1, after: 2, ...extra });

test('merging keeps the newest copy of a line, newest first, bounded', () => {
  const kept = [line('a', '2026-01-02T00:00:00.000Z'), line('b', '2026-01-01T00:00:00.000Z')];
  const incoming = [line('b', '2026-01-03T00:00:00.000Z'), line('c', '2026-01-04T00:00:00.000Z')];

  const merged = mergeActivity(kept, incoming);
  assert.deepEqual(merged.map((entry) => entry.id), ['c', 'b', 'a']);
  assert.equal(merged[1].at, '2026-01-03T00:00:00.000Z', 'the newer copy of b wins');

  assert.equal(mergeActivity(kept, incoming, 2).length, 2, 'the limit drops the oldest');
  assert.deepEqual(mergeActivity([], [{}]).length, 0, 'a line with no id is not a line');
});

test('a save seals the list and no log', () => {
  const document = { schema: 1, bookmarks: [], activity: [line('a', '2026-01-01T00:00:00.000Z')] };
  const sealed = stripActivity(document);

  assert.deepEqual(sealed.activity, []);
  assert.equal(document.activity.length, 1, 'the document being drawn is untouched');
});

test('a load draws the device’s log and folds in one an older build sealed', () => {
  const sealed = { schema: 1, bookmarks: [], activity: [line('old', '2026-01-01T00:00:00.000Z')] };
  const here = [line('new', '2026-01-05T00:00:00.000Z')];

  const drawn = activityFor(sealed, here);
  assert.deepEqual(drawn.map((entry) => entry.id), ['new', 'old']);
});
