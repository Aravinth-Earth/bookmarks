/**
 * Site-level category helpers: one registrable domain owns one category, and every bookmark of that
 * site inherits it. The rewrite is the upgrade path (decision B): majority wins, ties break to the
 * alphabetically smallest key, and a clean vault is never touched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_CATEGORY_LENGTH,
  addBookmark,
  createDocument,
  majorityCategory,
  setSiteCategory,
  siteCategoryMap,
  withSiteCategoriesApplied
} from '../public/bookmarks.js';

const T1 = Date.UTC(2026, 0, 1, 10, 0, 0);
const T2 = Date.UTC(2026, 0, 2, 10, 0, 0);
const at = (moment) => () => moment;

function bookmark(overrides = {}) {
  return {
    id: overrides.id ?? 'id-1',
    url: overrides.url ?? 'https://example.com/',
    hostname: overrides.hostname ?? 'example.com',
    origin: overrides.origin ?? 'https://example.com',
    name: overrides.name ?? 'Example',
    category: overrides.category ?? '',
    search: '',
    pinned: false,
    hideLabel: false,
    icon: null,
    color: null,
    createdAt: new Date(T1).toISOString(),
    updatedAt: new Date(T1).toISOString(),
    ...overrides
  };
}

function doc(bookmarks = []) {
  return { schema: 1, bookmarks, tombstones: [], prefs: { iconOnly: false } };
}

test('majorityCategory picks the most-used category', () => {
  assert.equal(majorityCategory(['Work', 'Work', 'News']), 'Work');
  assert.equal(majorityCategory(['news', 'Work', 'Work', 'news', 'work']), 'Work');
});

test('majorityCategory breaks ties to the alphabetically smallest key, including empty', () => {
  // '' (uncategorised) vs 'work' tie -> '' wins
  assert.equal(majorityCategory(['', 'Work', '', 'Work']), '');
  // 'alpha' vs 'beta' tie -> 'alpha'
  assert.equal(majorityCategory(['beta', 'alpha', 'beta', 'alpha']), 'alpha');
});

test('majorityCategory returns the most-used spelling for the winning key', () => {
  assert.equal(majorityCategory(['work', 'Work', 'WORK', 'news']), 'WORK');
  assert.equal(majorityCategory(['Work', 'work', 'work']), 'work');
});

test('majorityCategory returns empty string for empty input', () => {
  assert.equal(majorityCategory([]), '');
  assert.equal(majorityCategory(null), '');
});

test('siteCategoryMap groups by registrable site across subdomains', () => {
  const map = siteCategoryMap([
    bookmark({ id: '1', hostname: 'developer.mozilla.org', category: 'Docs' }),
    bookmark({ id: '2', hostname: 'www.mozilla.org', category: 'Docs' }),
    bookmark({ id: '3', hostname: 'support.mozilla.org', category: '' }),
    bookmark({ id: '4', hostname: 'news.ycombinator.com', category: 'News' })
  ]);

  assert.equal(map.get('mozilla.org'), 'Docs');
  assert.equal(map.get('ycombinator.com'), 'News');
  assert.equal(map.size, 2);
});

test('siteCategoryMap ignores bookmarks with no parseable hostname', () => {
  const map = siteCategoryMap([
    bookmark({ id: '1', hostname: '', category: 'Work' }),
    bookmark({ id: '2', hostname: undefined, category: 'Work' })
  ]);
  assert.equal(map.size, 0);
});

test('withSiteCategoriesApplied returns the same document when every bookmark already matches', () => {
  const document = doc([
    bookmark({ id: '1', hostname: 'www.mozilla.org', category: 'Docs' }),
    bookmark({ id: '2', hostname: 'developer.mozilla.org', category: 'Docs' }),
    bookmark({ id: '3', hostname: 'example.com', category: '' })
  ]);

  const result = withSiteCategoriesApplied(document, at(T2));
  assert.equal(result.changed, false);
  assert.equal(result.document, document);
});

test('withSiteCategoriesApplied rewrites a mixed site to the majority and leaves other sites alone', () => {
  const other = bookmark({ id: '3', hostname: 'example.com', category: 'Keep', updatedAt: new Date(T1).toISOString() });
  const document = doc([
    bookmark({ id: '1', hostname: 'www.mozilla.org', category: 'Docs', updatedAt: new Date(T1).toISOString() }),
    bookmark({ id: '2', hostname: 'developer.mozilla.org', category: 'News', updatedAt: new Date(T1).toISOString() }),
    other
  ]);

  const result = withSiteCategoriesApplied(document, at(T2));
  assert.equal(result.changed, true);
  assert.notEqual(result.document, document);
  assert.deepEqual(result.document.bookmarks.map((b) => b.category), ['Docs', 'Docs', 'Keep']);
  // mismatched bookmark was bumped, already-matching bookmark kept its stamp
  assert.equal(result.document.bookmarks[0].updatedAt, new Date(T1).toISOString());
  assert.equal(result.document.bookmarks[1].updatedAt, new Date(T2).toISOString());
  // other site untouched (same object)
  assert.equal(result.document.bookmarks[2], other);
  // input not mutated
  assert.equal(document.bookmarks[1].category, 'News');
});

test('withSiteCategoriesApplied is idempotent on a second run', () => {
  const document = doc([
    bookmark({ id: '1', hostname: 'www.mozilla.org', category: 'Docs' }),
    bookmark({ id: '2', hostname: 'developer.mozilla.org', category: 'News' })
  ]);

  const first = withSiteCategoriesApplied(document, at(T2));
  const second = withSiteCategoriesApplied(first.document, at(T2));
  assert.equal(second.changed, false);
  assert.equal(second.document, first.document);
});

test('withSiteCategoriesApplied leaves bookmarks with no site alone', () => {
  const orphan = bookmark({ id: '1', hostname: '', category: 'Weird' });
  const document = doc([orphan]);
  const result = withSiteCategoriesApplied(document, at(T2));
  assert.equal(result.changed, false);
  assert.equal(result.document, document);
});

test('setSiteCategory updates all bookmarks of the site across subdomains and leaves others', () => {
  const other = bookmark({ id: '3', hostname: 'example.com', category: 'Keep', updatedAt: new Date(T1).toISOString() });
  const document = doc([
    bookmark({ id: '1', hostname: 'www.mozilla.org', category: 'Old', updatedAt: new Date(T1).toISOString() }),
    bookmark({ id: '2', hostname: 'developer.mozilla.org', category: '', updatedAt: new Date(T1).toISOString() }),
    other
  ]);

  const next = setSiteCategory(document, 'mozilla.org', 'Docs', at(T2));
  assert.notEqual(next, document);
  assert.deepEqual(next.bookmarks.map((b) => b.category), ['Docs', 'Docs', 'Keep']);
  assert.equal(next.bookmarks[0].updatedAt, new Date(T2).toISOString());
  assert.equal(next.bookmarks[1].updatedAt, new Date(T2).toISOString());
  assert.equal(next.bookmarks[2], other);
  // input not mutated
  assert.equal(document.bookmarks[0].category, 'Old');
});

test('setSiteCategory clears a category with an empty value', () => {
  const document = doc([
    bookmark({ id: '1', hostname: 'mozilla.org', category: 'Docs', updatedAt: new Date(T1).toISOString() })
  ]);
  const next = setSiteCategory(document, 'mozilla.org', '   ', at(T2));
  assert.equal(next.bookmarks[0].category, '');
});

test('setSiteCategory returns the same document when nothing matches', () => {
  const document = doc([bookmark({ id: '1', hostname: 'example.com', category: 'Keep' })]);
  const next = setSiteCategory(document, 'mozilla.org', 'Docs', at(T2));
  assert.equal(next, document);
});

test('setSiteCategory rejects an over-long category with INVALID_CATEGORY', () => {
  const document = doc([bookmark({ id: '1', hostname: 'mozilla.org', category: '' })]);
  assert.throws(
    () => setSiteCategory(document, 'mozilla.org', 'x'.repeat(MAX_CATEGORY_LENGTH + 1), at(T2)),
    (error) => error.code === 'INVALID_CATEGORY'
  );
  // no mutation on rejection
  assert.equal(document.bookmarks[0].category, '');
});

test('setSiteCategory returns the same document when category already matches', () => {
  const document = doc([
    bookmark({ id: '1', hostname: 'mozilla.org', category: 'Docs', updatedAt: new Date(T1).toISOString() })
  ]);
  const next = setSiteCategory(document, 'mozilla.org', 'Docs', at(T2));
  assert.equal(next, document);
});
