/**
 * Importing the library that already exists, and exporting one that still will.
 *
 * The retired app's `sites.json` is the first shape these tests use, because it is the only
 * input that actually exists: 194 entries with `click_count`, `button_color` and dates. A file
 * with one bad URL must still land its good ones.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addBookmark,
  createDocument,
  deleteBookmark,
  mergeDocuments,
  updateBookmark
} from '../public/bookmarks.js';
import {
  MAX_IMPORT_BYTES,
  MAX_IMPORT_SKEW_MS,
  PLAIN_FORMAT,
  PROFILE_PLAIN_FORMAT,
  PROFILE_SEALED_FORMAT,
  SEALED_FORMAT,
  exportBrowserBookmarks,
  exportPlain,
  exportPlainProfile,
  exportSealed,
  exportSealedProfile,
  importBrowserBookmarks,
  importPlain,
  linkHref,
  mergeInto,
  normalizeHistory,
  parseSealed,
  parseSealedBackup,
  sanitizeDocument
} from '../public/import-export.js';

const T1 = Date.UTC(2025, 11, 26, 10, 30, 0);
const T2 = Date.UTC(2025, 11, 27, 15, 45, 0);
const NOW = Date.UTC(2026, 0, 1);
const now = () => NOW;

const LEGACY = [
  {
    url: 'https://example.com',
    name: 'Example',
    click_count: 42,
    button_color: '#4a90e2',
    is_familiar: true,
    created_date: '2025-12-26T10:30:00Z',
    last_updated: '2025-12-27T15:45:00Z'
  },
  {
    url: 'github.com',
    name: '',
    actual_name: 'GitHub',
    click_count: 7,
    button_color: 'not-a-colour'
  },
  { url: 'nameless.example', name: '', actual_name: '' },
  { url: 'javascript:alert(1)', name: 'Nope', click_count: 1 }
];

test('the retired sites.json imports, with its dates and colours', () => {
  const { document, statistics } = importPlain(LEGACY, now);

  assert.equal(statistics.imported, 3);
  assert.equal(statistics.skipped, 1);
  assert.equal(statistics.duplicates, 0);
  assert.equal(document.bookmarks.length, 3);

  const example = document.bookmarks.find((bookmark) => bookmark.hostname === 'example.com');
  assert.equal(example.url, 'https://example.com/');
  assert.equal(example.name, 'Example');
  assert.equal(example.color, '#4a90e2');
  assert.equal(example.createdAt, new Date(T1).toISOString());
  assert.equal(example.updatedAt, new Date(T2).toISOString());
  assert.equal(example.hideLabel, true, 'is_familiar means icon-only');

  const github = document.bookmarks.find((bookmark) => bookmark.hostname === 'github.com');
  assert.equal(github.name, '', 'actual_name is never promoted to a label');
  assert.equal(github.search, 'GitHub', 'it is kept as a hidden search term');
  assert.equal(github.url, 'https://github.com/');
  assert.equal(github.color, null, 'an invalid colour is dropped, not stored');
  assert.equal(github.hideLabel, true, 'an unnamed entry stays an icon-only pill');

  const nameless = document.bookmarks.find((bookmark) => bookmark.hostname === 'nameless.example');
  assert.equal(nameless.hideLabel, true, 'no label means an icon-only pill');
});

test('a plain export and a bare document both import', () => {
  const first = importPlain(LEGACY, now).document;

  const fromWrapper = importPlain(exportPlain(first, now), now);
  assert.equal(fromWrapper.statistics.imported, 3);
  assert.equal(fromWrapper.document.bookmarks.length, 3);

  const fromDocument = importPlain(first, now);
  assert.equal(fromDocument.statistics.imported, 3);
  assert.equal(fromDocument.document.bookmarks.length, 3);
});

test('a duplicate inside one import is counted, not added twice', () => {
  const { document, statistics } = importPlain(
    [
      { url: 'example.com', name: 'One' },
      { url: 'https://example.com', name: 'Two' }
    ],
    now
  );

  assert.equal(statistics.imported, 1);
  assert.equal(statistics.duplicates, 1);
  assert.equal(document.bookmarks.length, 1);
  assert.equal(document.bookmarks[0].name, 'One');

  /* The dialog names the offender, so the count alone is not enough: the second row of the file
     is the one that was dropped, and it has to be identifiable. */
  assert.deepEqual(statistics.repeats, [{ url: 'https://example.com', name: 'Two' }]);
});

test('a malformed payload is refused rather than half-read', () => {
  assert.throws(() => importPlain('{not json', now), /not JSON/);
  assert.throws(() => importPlain({ hello: 'world' }, now), /not a bookmark export/);
  assert.throws(() => importPlain(42, now), /not a bookmark export/);
  assert.throws(() => importPlain(null, now), /not a bookmark export/);
});

test('merging an import matches by URL and applies the same rules as a sync', () => {
  const existing = importPlain(
    [{ url: 'example.com', name: 'Existing', click_count: 5, last_updated: '2026-01-02T00:00:00' }],
    now
  ).document;

  const incoming = importPlain(
    [
      /* Older edit: the existing name wins, the larger click count survives. */
      { url: 'example.com', name: 'Stale', click_count: 3, last_updated: '2026-01-01T00:00:00' },
      { url: 'new.example.org', name: 'Fresh', click_count: 1 }
    ],
    now
  ).document;

  const { document, statistics } = mergeInto(existing, incoming, now);
  assert.equal(statistics.updated, 1);
  assert.equal(statistics.added, 1);
  assert.equal(statistics.skipped, 0);
  assert.equal(document.bookmarks.length, 2);

  const example = document.bookmarks.find((bookmark) => bookmark.hostname === 'example.com');
  assert.equal(example.name, 'Existing');

  assert.ok(document.bookmarks.some((bookmark) => bookmark.hostname === 'new.example.org'));
});

test('a browser bookmark file imports, decoding entities and keeping the added date', () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
    <DT><A HREF="https://news.example.com/?a=1&amp;b=2" ADD_DATE="1766232000">News &amp; Views</A>
    <DT><A HREF="https://tools.example.org/">Tools &#39;n&#39; things</A>
    <DT><A HREF="javascript:alert(1)">Bookmarklet</A>
    <DT><A HREF="place:type=6">Recent</A>
</DL><p>`;

  const { document, statistics } = importBrowserBookmarks(html, now);
  assert.equal(statistics.imported, 2);
  assert.equal(document.bookmarks.length, 2);
  /* A browser file lists bookmarklets and app links beside real pages. They are refused, and counted: a file that
     held four links must not be reported as holding two. */
  assert.equal(statistics.skipped, 2, 'the javascript: and place: links are counted as left out');
  assert.equal(statistics.seen, 4, 'the dialog counts what the file held');
  assert.equal(statistics.overCap, 0, 'nothing was refused for want of room');

  const news = document.bookmarks.find((bookmark) => bookmark.hostname === 'news.example.com');
  assert.equal(news.name, 'News & Views');
  assert.equal(news.url, 'https://news.example.com/?a=1&b=2');
  assert.equal(news.createdAt, new Date(1766232000 * 1000).toISOString());

  const tools = document.bookmarks.find((bookmark) => bookmark.hostname === 'tools.example.org');
  assert.equal(tools.name, "Tools 'n' things");
});

test('a name with a formed tag inside it loses every tag, not only the first pass', () => {
  const html = '<DL><DT><A HREF="https://nested.example/"><<b>Nested</b></A></DL>';
  const { document } = importBrowserBookmarks(html, now);
  assert.equal(document.bookmarks[0].name, 'Nested');
});

test('an import larger than the limit is refused before it is parsed', () => {
  const huge = 'x'.repeat(MAX_IMPORT_BYTES + 1);

  assert.throws(() => importPlain(huge, now), /too large/);
  assert.throws(() => importBrowserBookmarks(huge, now), /too large/);
});

test('a file of unclosed anchors is scanned in linear time', () => {
  /* The old expression rescanned the rest of the file from every `<a`, which is quadratic: this
     input took seconds and a larger one froze the tab. The scan has to finish without revisiting
     the tail, and an anchor with no closing tag is not an entry. */
  const html = '<a href="https://example.com/">'.repeat(30_000);
  const started = Date.now();
  const { document } = importBrowserBookmarks(html, now);
  const elapsed = Date.now() - started;

  assert.equal(document.bookmarks.length, 0);
  assert.ok(elapsed < 1000, `the scan took ${elapsed}ms`);
});

test('a wrapper inside a wrapper is refused, and one wrapper still imports', () => {
  const document = importPlain(LEGACY, now).document;
  const refused = (error) =>
    error.code === 'INVALID_IMPORT' && /wrapped more than once/.test(error.message);

  assert.throws(
    () => importPlain({ format: PLAIN_FORMAT, document: exportPlain(document, now) }, now),
    refused
  );

  /* A file can nest its own envelope as deep as it likes, and following them all used to spend
     the stack until the tab gave up. The second envelope is refused where it is found. */
  let nested = document;
  for (let depth = 0; depth < 50_000; depth += 1) {
    nested = { format: PLAIN_FORMAT, document: nested };
  }
  assert.throws(() => importPlain(nested, now), refused);

  const fromOneWrapper = importPlain(exportPlain(document, now), now);
  assert.equal(fromOneWrapper.statistics.imported, 3);
  assert.deepEqual(
    fromOneWrapper.document.bookmarks.map((bookmark) => bookmark.url).sort(),
    document.bookmarks.map((bookmark) => bookmark.url).sort()
  );
});

test('a browser export re-imports to the same two bookmarks', () => {
  const original = importPlain(LEGACY, now).document;
  const html = exportBrowserBookmarks(original);

  assert.match(html, /^<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
  assert.match(html, /<A HREF="https:\/\/example\.com\/"/i);

  const again = importBrowserBookmarks(html, now);
  assert.equal(again.statistics.imported, 3);
  assert.deepEqual(
    again.document.bookmarks.map((bookmark) => bookmark.url).sort(),
    original.bookmarks.map((bookmark) => bookmark.url).sort()
  );
});

test('a sealed backup round-trips and refuses anything else', () => {
  const sealed = { iv: 'abcdefghijkl', ct: 'opqrstuvwxyz' };
  const envelope = exportSealed(sealed, now);

  assert.equal(envelope.format, SEALED_FORMAT);
  assert.deepEqual(parseSealed(envelope), sealed);
  assert.deepEqual(parseSealed(JSON.stringify(envelope)), sealed);

  /* The KDF rides with the box. An Argon2id vault restored from its own backup has to derive
     with Argon2id; without the marker the restore path can only assume PBKDF2, and the backup
     never opens with its own phrase. */
  const argon = { iv: 'abcdefghijkl', ct: 'opqrstuvwxyz', at: 1, kdf: 'argon2id' };
  const argonEnvelope = exportSealed(argon, now);
  assert.equal(argonEnvelope.vault.kdf, 'argon2id');
  assert.deepEqual(parseSealed(argonEnvelope), argon);
  assert.deepEqual(parseSealed(JSON.stringify(argonEnvelope)), argon);

  /* An unknown value is not a KDF; it is dropped rather than carried into a derivation. */
  const unknown = { ...argonEnvelope, vault: { ...argonEnvelope.vault, kdf: 'scrypt' } };
  assert.equal(parseSealed(unknown).kdf, undefined);

  assert.throws(() => parseSealed({ format: 'other/1' }), /not a sealed backup/);
  assert.throws(() => parseSealed({ format: SEALED_FORMAT }), /no sealed vault/);
  assert.throws(() => parseSealed('{not json'), /not JSON/);
  assert.throws(() => exportSealed(null, now), /no sealed vault/);
});

test('the plain export names its format and carries the document untouched', () => {
  const document = importPlain(LEGACY, now).document;
  const envelope = exportPlain(document, now);

  assert.equal(envelope.format, PLAIN_FORMAT);
  assert.equal(envelope.document, document);
  assert.equal(envelope.exported_at, new Date(NOW).toISOString());
  assert.equal(envelope.collected, undefined, 'a vault-only export has no collected section');
  assert.deepEqual(createDocument().bookmarks, []);
});

test('a plain export carries collected rows beside the vault and returns them on import', () => {
  const document = importPlain(LEGACY, now).document;
  const collected = [
    {
      url: 'https://collected.example/',
      host: 'collected.example',
      visits: 4,
      firstSeenAt: '2025-12-26T10:30:00.000Z',
      lastSeenAt: '2025-12-27T15:45:00.000Z',
      private: false
    }
  ];

  const envelope = exportPlain(document, now, collected);
  assert.deepEqual(envelope.collected, collected, 'the collected rows ride beside the document');

  const back = importPlain(JSON.stringify(envelope), now);
  assert.equal(back.document.bookmarks.length, 3, 'collected rows are not turned into bookmarks');
  assert.deepEqual(back.collected, collected, 'the collected rows come back out unchanged');
  assert.equal(importPlain(exportPlain(document, now), now).collected.length, 0);
});

test('a plain export brought back into an empty vault is the vault it was taken from', () => {
  /* Every field the model defines is set to something other than its default, so a field the
     import drops cannot pass by looking like one that was never there. */
  const T0 = Date.UTC(2025, 5, 1, 9, 0, 0);
  const T1 = Date.UTC(2025, 5, 2, 9, 0, 0);
  const T2 = Date.UTC(2025, 5, 3, 9, 0, 0);
  const T3 = Date.UTC(2025, 5, 4, 9, 0, 0);
  const at = (moment) => () => moment;

  const added = addBookmark(
    createDocument(),
    {
      url: 'https://example.com/deep',
      name: 'Example',
      search: 'Hidden Title',
      hideLabel: true
    },
    at(T0)
  );
  const clickedId = added.bookmark.id;

  let document = updateBookmark(
    added.document,
    clickedId,
    { pinned: true, icon: 'data:image/png;base64,AAAA', color: '#ff0000' },
    at(T1)
  );

  const gone = addBookmark(document, { url: 'https://gone.example/', name: 'Gone' }, at(T0));
  document = deleteBookmark(gone.document, gone.bookmark.id, at(T3));
  document = { ...document, prefs: { ...document.prefs, iconOnly: true, sort: 'recent' } };

  /* The fields the equality below is about, named once so a later edit that stops setting one
     cannot make the test pass by comparing two defaults. */
  const exported = document.bookmarks[0];
  assert.equal(exported.pinned, true);
  assert.equal(exported.icon, 'data:image/png;base64,AAAA');
  assert.equal(exported.color, '#ff0000');
  assert.equal(document.tombstones.length, 1);
  assert.equal(document.prefs.iconOnly, true);

  const file = JSON.stringify(exportPlain(document, at(T3)));
  const { document: back, statistics } = importPlain(file, at(T3));

  assert.equal(statistics.imported, 1);
  assert.deepEqual(back.bookmarks, document.bookmarks, 'every field of every record crosses');
  assert.deepEqual(back.tombstones, document.tombstones, 'the deletion crosses with it');
  assert.deepEqual(back.prefs, document.prefs, 'the view it was taken from crosses too');

});

test('a file that repeats an id still gives each record its own', () => {
  /* Identity crosses with the record, so a file naming one id twice must not produce two
     records that answer to it: every later lookup would find the first. */
  const { document, statistics } = importPlain(
    [
      { id: 'same', url: 'https://one.example/', name: 'One' },
      { id: 'same', url: 'https://two.example/', name: 'Two' }
    ],
    now
  );

  assert.equal(statistics.imported, 2);
  assert.equal(document.bookmarks[0].id, 'same', 'the first keeps the id the file gave it');
  assert.equal(new Set(document.bookmarks.map((bookmark) => bookmark.id)).size, 2);
});

test('a file stamped past this device clock arrives at the import time, and stays deletable', () => {
  /* A file can be written by anything: an old export, another app, or a person with an editor.
     A record stamped in the year 9999 outranks every later edit, so the next merge puts back a
     bookmark that was just deleted, and keeps doing it. */
  const iso = (moment) => new Date(moment).toISOString();
  const envelope = (record) =>
    JSON.stringify(
      exportPlain(
        { schema: 1, bookmarks: [record], tombstones: [], prefs: { iconOnly: false } },
        now
      )
    );
  const record = (overrides) => ({
    id: 'future-1',
    url: 'https://future.example/',
    hostname: 'future.example',
    origin: 'https://future.example',
    name: 'Future',
    search: '',
    pinned: false,
    hideLabel: false,
    icon: null,
    color: null,
    createdAt: iso(NOW),
    updatedAt: iso(NOW),
    ...overrides
  });

  /* A clock a little fast is believed: a restore from a device a minute ahead keeps its dates. */
  const near = importPlain(
    envelope(
      record({
        createdAt: iso(NOW + 60_000),
        updatedAt: iso(NOW + 60_000)
      })
    ),
    now
  ).document;
  assert.ok(60_000 < MAX_IMPORT_SKEW_MS, 'a minute is inside the allowance');
  assert.equal(near.bookmarks[0].updatedAt, iso(NOW + 60_000));

  /* A stamp past the allowance is a mistake rather than a time, and is read as the arrival. */
  const far = importPlain(
    envelope(
      record({
        createdAt: '+033658-09-27T01:46:40.000Z',
        updatedAt: iso(Date.UTC(9999, 0, 1))
      })
    ),
    now
  ).document;
  const landed = far.bookmarks[0];
  assert.equal(landed.createdAt, iso(NOW), 'a creation past the clock reads as the import');
  assert.equal(landed.updatedAt, iso(NOW), 'an edit past the clock reads as the import');

  /* The deletion, then the copy another device still holds. The record must not come back. */
  const deleted = deleteBookmark(far, landed.id, () => NOW + 60_000);
  assert.equal(deleted.bookmarks.length, 0);

  const merged = mergeDocuments(deleted, far, () => NOW + 120_000);
  assert.equal(merged.document.bookmarks.length, 0, 'the deletion holds against that copy');
  assert.equal(merged.document.tombstones.length, 1, 'and the tombstone survives the merge');
});

/* A document that arrived from outside this page: a sealed backup written by an older build, a
   copy from another device, or a hand-edited file. Three of these four URLs are not bookmarks. */
function documentWithRefusedUrls() {
  const at = new Date(T1).toISOString();
  const record = (id, url, name) => ({
    id,
    url,
    hostname: 'example.com',
    origin: 'https://example.com',
    name,
    createdAt: at,
    updatedAt: at
  });

  return {
    ...createDocument(),
    prefs: { iconOnly: true, view: 'pills', updatedAt: T1 },
    bookmarks: [
      record('kept', 'https://example.com/x', 'Example'),
      record('script', 'javascript:alert(1)', 'Script'),
      record('data', 'data:text/html,<script>alert(1)</script>', 'Data'),
      record('vbscript', 'vbscript:msgbox(1)', 'VBScript')
    ]
  };
}

test('a document is sanitised to its http and https entries, and the rest are counted', () => {
  const { document, dropped } = sanitizeDocument(documentWithRefusedUrls());

  assert.equal(dropped, 3);
  assert.deepEqual(
    document.bookmarks.map((bookmark) => bookmark.url),
    ['https://example.com/x']
  );
  /* Everything that is not a bookmark list crosses untouched. */
  assert.equal(document.schema, createDocument().schema);
  assert.deepEqual(document.prefs, { iconOnly: true, view: 'pills', updatedAt: T1 });
});

test('a browser export writes only the entries that pass the URL rule', () => {
  const html = exportBrowserBookmarks(documentWithRefusedUrls());

  assert.equal((html.match(/<A HREF=/gi) ?? []).length, 1);
  assert.match(html, /<A HREF="https:\/\/example\.com\/x"/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /data:/i);
  assert.doesNotMatch(html, /vbscript:/i);
});

test('sanitising a document leaves the document it was given untouched', () => {
  const input = documentWithRefusedUrls();
  const before = structuredClone(input);

  const { document } = sanitizeDocument(input);

  assert.notEqual(document, input);
  assert.notEqual(document.bookmarks, input.bookmarks);
  assert.deepEqual(input, before);
});

/* The row builder asks this before it sets `href`, so a refused URL becomes a row with no live
   link rather than a link the browser would run. No DOM is needed to state that boundary. */
test('a row gets an address only when the URL rule would open it', () => {
  assert.equal(linkHref('https://example.com/x'), 'https://example.com/x');
  assert.equal(linkHref('example.com'), 'https://example.com/');
  assert.equal(linkHref('javascript:alert(1)'), null);
  assert.equal(linkHref('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(linkHref('vbscript:msgbox(1)'), null);
  assert.equal(linkHref(''), null);
  assert.equal(linkHref(undefined), null);
});

test('a document round-trip keeps the label choice it was exported with', () => {
  const document = importPlain(
    [{ url: 'quiet.example', name: '', hideLabel: false }],
    now
  ).document;

  assert.equal(document.bookmarks[0].hideLabel, false);
  assert.equal(document.bookmarks[0].name, '');

  const again = importPlain(exportPlain(document, now), now).document;
  assert.equal(again.bookmarks[0].hideLabel, false, 'an explicit false survives the round-trip');
});

test('a sealed backup carries the count it was sealed at, and a file without one stays legacy', () => {
  const sealed = { iv: 'aXY', ct: 'Y3Q', at: 4, iterations: 600_000 };
  const envelope = exportSealed(sealed, now);
  assert.equal(envelope.vault.iterations, 600_000);
  assert.deepEqual(parseSealed(JSON.stringify(envelope)), sealed);

  /* A backup written before the count existed names none, and reads as the legacy count where it is opened. */
  const older = exportSealed({ iv: 'aXY', ct: 'Y3Q', at: 4 }, now);
  assert.equal('iterations' in older.vault, false);
  assert.equal('iterations' in parseSealed(JSON.stringify(older)), false);

  /* A count that is not a positive integer is dropped rather than trusted. */
  const nonsense = parseSealed(JSON.stringify({ ...envelope, vault: { ...envelope.vault, iterations: -5 } }));
  assert.equal('iterations' in nonsense, false);
});

test('a folder in a browser file names no bookmark, and a repeated title keeps its own address', () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
    <DT><H3>Folder A</H3>
    <DL><p>
        <DT><A HREF="https://a.example/1">Same title</A>
        <DT><H3>Deeper</H3>
        <DL><p>
            <DT><A HREF="https://a.example/2">Same title</A>
        </DL><p>
    </DL><p>
    <DT><A HREF="https://a.example/3">Same &amp; title</A>
    <DT><A HREF="https://a.example/1">Same title again</A>
</DL><p>`;

  const { document, statistics } = importBrowserBookmarks(html, now);
  assert.equal(statistics.imported, 3);
  assert.equal(statistics.duplicates, 1, 'the file repeats a.example/1');
  assert.deepEqual(document.bookmarks.map((bookmark) => bookmark.name).sort(), ['Same & title', 'Same title', 'Same title']);
  /* A folder heading is structure, not a page. */
  assert.equal(document.bookmarks.some((bookmark) => /Folder|Deeper/.test(bookmark.name)), false);
});

test('a file larger than the old ceiling imports every distinct address, and repeats are counted once', () => {
  const entries = [];
  for (let index = 0; index < 600; index += 1) entries.push({ url: `https://site${index}.example/page`, name: `Site ${index}` });
  for (let index = 0; index < 20; index += 1) entries.push({ url: `https://site${index}.example/page`, name: `Site ${index} again` });

  const { document, statistics } = importPlain(entries, now);
  assert.equal(document.bookmarks.length, 600);
  assert.equal(statistics.imported, 600);
  assert.equal(statistics.duplicates, 20, 'the file repeats twenty addresses');
  assert.equal(statistics.repeats.length, 20);
});

test('a category round-trips through a plain export and import', () => {
  const document = importPlain(
    [{ url: 'https://news.example/', name: 'News', category: 'news' }],
    now
  ).document;
  assert.equal(document.bookmarks[0].category, 'news');

  const envelope = exportPlain(document, now);
  assert.equal(envelope.document.bookmarks[0].category, 'news', 'the plain export carries the record as it is');
  assert.equal(sanitizeDocument(document).document.bookmarks[0].category, 'news');

  const back = importPlain(JSON.parse(JSON.stringify(envelope)), now).document;
  assert.equal(back.bookmarks[0].category, 'news', 'the re-imported record keeps its category');
});

test('a legacy entry keeps the category it carries and defaults to empty when it has none', () => {
  const { document } = importPlain(
    [
      { url: 'https://filed.example/', name: 'Filed', category: 'reading' },
      { url: 'https://unfiled.example/', name: 'Unfiled' }
    ],
    now
  );

  const filed = document.bookmarks.find((bookmark) => bookmark.hostname === 'filed.example');
  assert.equal(filed.category, 'reading');
  const unfiled = document.bookmarks.find((bookmark) => bookmark.hostname === 'unfiled.example');
  assert.equal(unfiled.category, '');
});

test('a merge keeps categories on added and matched records', () => {
  const existing = importPlain(
    [
      {
        url: 'https://kept.example/',
        name: 'Kept',
        category: 'news',
        updatedAt: '2025-12-01T00:00:00Z'
      },
      {
        url: 'https://edited.example/',
        name: 'Edited old',
        category: 'old',
        updatedAt: '2025-12-01T00:00:00Z'
      }
    ],
    now
  ).document;
  const incoming = importPlain(
    [
      {
        url: 'https://edited.example/',
        name: 'Edited new',
        category: 'tools',
        updatedAt: '2025-12-02T00:00:00Z'
      },
      { url: 'https://added.example/', name: 'Added', category: 'reading' }
    ],
    now
  ).document;

  const { document, statistics } = mergeInto(existing, incoming, now);
  assert.equal(statistics.added, 1);
  assert.equal(statistics.updated, 1);

  const categoryOf = (host) => document.bookmarks.find((bookmark) => bookmark.hostname === host).category;
  assert.equal(categoryOf('kept.example'), 'news', 'an untouched local category stays');
  assert.equal(categoryOf('edited.example'), 'tools', 'the newer edit brings its category');
  assert.equal(categoryOf('added.example'), 'reading', 'an added record arrives with its category');
});

test('a browser bookmark file imports with no category', () => {
  const html = '<DL><DT><A HREF="https://browser.example/">Browser</A></DL>';
  const { document } = importBrowserBookmarks(html, now);

  assert.equal(document.bookmarks[0].category, '', 'browser exports stay uncategorised');
});

test('a profile plain backup carries the vault and the collected history together', () => {
  const document = exportPlain(createDocument(), now).document;
  const history = {
    visits: [
      { url: 'https://a.example/', visitedMs: 1_700_000_000_000, profileId: 'p1' },
      { url: 'https://a.example/', visitedMs: 1_700_000_000_000, profileId: 'p1' },
      { url: 'https://b.example/', visitedMs: 1_700_000_001_000, profileId: 'p1' },
      { url: 'javascript:alert(1)', visitedMs: 1_700_000_002_000 }
    ],
    earlier: [
      { url: 'https://old.example/', visits: 8, firstSeenAt: '2024-01-01T00:00:00Z', lastSeenAt: '2025-01-01T00:00:00Z' },
      { url: 'https://old.example/', visits: 12, firstSeenAt: '2024-06-01T00:00:00Z', lastSeenAt: '2025-06-01T00:00:00Z' },
      { url: 'https://zero.example/', visits: 0 }
    ]
  };

  const envelope = exportPlainProfile(document, history, now);
  assert.equal(envelope.format, PROFILE_PLAIN_FORMAT);
  assert.equal(envelope.history.visits.length, 2, 'the repeated visit is kept once and the bad URL is dropped');
  assert.deepEqual(envelope.history.earlier, [
    {
      url: 'https://old.example/',
      source: 'legacy',
      visits: 12,
      firstSeenAt: '2024-01-01T00:00:00.000Z',
      lastSeenAt: '2025-06-01T00:00:00.000Z'
    }
  ]);

  const back = importPlain(JSON.stringify(envelope), now);
  assert.equal(back.document.bookmarks.length, 0);
  assert.equal(back.collected.length, 0, 'a profile backup does not use the old flat collected list');
  assert.deepEqual(back.history, envelope.history, 'the history round-trips unchanged');
});

test('a profile plain backup refuses a nested envelope, like the older wrapper', () => {
  const envelope = exportPlainProfile(exportPlain(createDocument(), now).document, { visits: [], earlier: [] }, now);
  const nested = { format: PROFILE_PLAIN_FORMAT, document: envelope, history: { visits: [], earlier: [] } };
  assert.throws(() => importPlain(nested, now), /wrapped more than once/);
});

test('a profile sealed backup keeps both boxes and still parses the vault half', () => {
  const sealed = { iv: 'aXY', ct: 'Y3Q', at: 4, kdf: 'argon2id', iterations: 210000 };
  const box = { iv: 'boxiv', ct: 'boxct' };
  const envelope = exportSealedProfile(sealed, box, now);
  assert.equal(envelope.format, PROFILE_SEALED_FORMAT);
  assert.deepEqual(envelope.vault, { iv: 'aXY', ct: 'Y3Q', at: 4, kdf: 'argon2id', iterations: 210000 });
  assert.deepEqual(envelope.history, box);

  const parsed = parseSealedBackup(JSON.stringify(envelope));
  assert.equal(parsed.format, PROFILE_SEALED_FORMAT);
  assert.deepEqual(parsed.sealed, sealed);
  assert.deepEqual(parsed.historyBox, box);
  assert.deepEqual(parseSealed(envelope), sealed, 'the vault-only reader still finds the sealed vault');

  const legacy = parseSealedBackup(exportSealed(sealed, now));
  assert.equal(legacy.format, SEALED_FORMAT);
  assert.equal(legacy.historyBox, null, 'an older backup has no collected history');

  assert.throws(() => exportSealedProfile(sealed, null, now), /no collected history/);
  assert.throws(
    () => parseSealedBackup({ ...envelope, history: undefined }),
    /no collected history/,
    'a newer backup without its history box is refused rather than silently restored as vault-only'
  );
});

test('normalizeHistory keeps only usable rows and sorts them', () => {
  const history = normalizeHistory({
    visits: [
      { url: 'https://b.example/', visitedMs: 2, profileId: 'p' },
      { url: 'https://a.example/', visitedMs: 2, profileId: 'p' },
      { url: 'https://a.example/', visitedMs: -1 },
      { url: 'not a url', visitedMs: 3 }
    ],
    earlier: [{ url: 'https://b.example/', visits: 2 }, { url: 'https://a.example/', visits: 1 }]
  });
  assert.deepEqual(history.visits.map((visit) => visit.url), ['https://a.example/', 'https://b.example/']);
  assert.deepEqual(history.earlier.map((row) => row.url), ['https://a.example/', 'https://b.example/']);
  const withExtension = normalizeHistory({
    extension: {
      visits: [{ url: 'https://ext.example/', visitedMs: 5 }, { url: 'javascript:alert(1)', visitedMs: 6 }],
      earlier: [{ url: 'https://ext-old.example/', visits: 3 }]
    }
  });
  assert.deepEqual(withExtension.extension.visits, [{ url: 'https://ext.example/', visitedMs: 5 }]);
  assert.equal(withExtension.extension.earlier[0].url, 'https://ext-old.example/');
  assert.equal(withExtension.extension.earlier[0].source, 'legacy');

  /* Two sources for one address are two rows (their totals add); a repeated source keeps the larger number. */
  const slots = normalizeHistory({
    earlier: [
      { url: 'https://slot.example/', source: 'uses:one', visits: 5, firstSeenAt: '2025-01-01T00:00:00Z' },
      { url: 'https://slot.example/', source: 'uses:two', visits: 3, firstSeenAt: '2024-01-01T00:00:00Z' },
      { url: 'https://slot.example/', source: 'uses:one', visits: 7, firstSeenAt: '2025-06-01T00:00:00Z' }
    ]
  });
  assert.deepEqual(
    slots.earlier.map((row) => [row.source, row.visits]),
    [
      ['uses:one', 7],
      ['uses:two', 3]
    ],
    'sources stay separate and a repeated source keeps its larger total'
  );
  assert.equal(slots.earlier[0].firstSeenAt, '2025-01-01T00:00:00.000Z');
  assert.deepEqual(
    normalizeHistory(null),
    { visits: [], earlier: [], extension: { visits: [], earlier: [] } },
    'no history is an empty history'
  );
});
