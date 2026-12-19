/**
 * The guide is served by the app, from one template.
 *
 * It is the one part of this origin that search engines may index, and the one part a person can read without a vault.
 * These are the pure pieces: which paths exist, and that every page comes out with its title, its nav and only its
 * two named scripts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { DOC_GROUPS, DOCS_PAGES, docsPage } from '../src/docs.js';
import { legalPage } from '../src/legal.js';

test('every guide page belongs to exactly one group', () => {
  const grouped = DOC_GROUPS.flatMap((group) => group.slugs);
  for (const page of DOCS_PAGES) {
    assert.equal(grouped.filter((slug) => slug === page.slug).length, 1, page.slug);
  }
  assert.equal(new Set(grouped).size, DOCS_PAGES.length);
});

test('the index lists every page', () => {
  const page = docsPage('/docs');
  assert.ok(page);
  for (const entry of DOCS_PAGES) {
    assert.match(page.html, new RegExp(`href="/docs/${entry.slug}"`), entry.slug);
    /* The sidebar is the whole guide: every page's sections are links from every page. */
    for (const section of entry.sections) {
      assert.match(page.html, new RegExp(`href="\/docs\/${DOCS_PAGES[0].slug}#`));
    }
    assert.match(page.html, new RegExp(entry.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(page.canonical, '/docs');
});

test('each page is one article with the nav and only its two named scripts', () => {
  /* Allowlist, not a count: the first-party collector is the one named exception to the old one-script rule. */
  const assertScripts = (html, label) => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((tag) => tag[1]);
    assert.equal(scripts.length, 2, `${label} carries the filter and the collector only`);
    assert.deepEqual(
      scripts.map((attrs) => attrs.match(/\bsrc="([^"]+)"/)?.[1] ?? null).sort(),
      ['/docs/docs.js', '/e.js'],
      `${label} loads no third-party, stray or inline script`
    );
  };

  for (const entry of DOCS_PAGES) {
    const page = docsPage(`/docs/${entry.slug}`);
    assert.ok(page, entry.slug);
    assert.match(page.html, /<h1>/);
    assert.match(page.html, new RegExp(`<title>${entry.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ·`));
    assert.match(page.html, /href="\/docs\/docs\.css"/);
    assertScripts(page.html, entry.slug);
    assert.equal(page.canonical, `/docs/${entry.slug}`);
  }
  assertScripts(docsPage('/docs').html, 'guide index');
});

test('a page carries its place in the guide and an index of its own sections', () => {
  for (const entry of DOCS_PAGES) {
    const page = docsPage(`/docs/${entry.slug}`);
    assert.match(page.html, /<nav class="crumbs" aria-label="Breadcrumb">/);
    assert.match(page.html, new RegExp(`aria-current="page">${entry.title}<`));
    assert.match(page.html, /<aside class="toc" aria-label="On this page">/);
    for (const section of entry.sections) {
      assert.match(
        page.html,
        new RegExp(`class="toc"[\\s\\S]*href="#${section.heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/, '')}"`)
      );
    }
  }
  const index = docsPage('/docs');
  for (const group of DOC_GROUPS) assert.match(index.html, new RegExp(group.title));
});

test('an unknown path is not a page', () => {
  assert.equal(docsPage('/docs/nope'), null);
  assert.equal(docsPage('/docs/start/extra'), null);
});

test('the guide answers the questions that came from real use', () => {
  const start = docsPage('/docs/start');
  assert.match(start.html, /class="callout"/);
  assert.match(start.html, /left click and a right click/);
  assert.match(start.html, /A first five minutes/);

  const collected = docsPage('/docs/collected');
  assert.match(collected.html, /Why a visit did not count/);
  assert.match(collected.html, /per profile and is never synced/);

  const sync = docsPage('/docs/sync');
  assert.match(sync.html, /Before you turn it on/);
  assert.match(sync.html, /What happens on each device/);

  const faq = docsPage('/docs/faq');
  assert.match(faq.html, /I right-clicked and the count did not move/);
  assert.match(faq.html, /Does anything expire/);
  assert.match(faq.html, /What happens if the service shuts down/);
});

test('the contents filter reads deep enough to find a word inside a table', () => {
  /* "pause" is in the collected page's "What it does, part by part" table, more than 220 characters in: the old
     excerpt stopped before it, and the search answered "nothing matches" for a word on the page. */
  const page = docsPage('/docs/collected');
  assert.match(page.html, /data-search="[^"]*pause/);
  const start = docsPage('/docs/start');
  assert.match(start.html, /data-search="[^"]*extension/);
});

test('the wide legal table keeps its columns and scrolls instead of squeezing them', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/docs/docs.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /\.legal-article \.table-wrap > table \{ min-width: 40rem; \}/,
    'the four prose columns have a floor before the wrapper scrolls'
  );

  const page = legalPage('/legal/privacy/');
  assert.match(page.html, /<div class="table-wrap"[^>]*><table>/, 'the table sits in its own scroller');
  // A scroller with no focusable child cannot be scrolled from the keyboard,
  // so the wrapper is a named region and a tab stop (WCAG 2.1.1).
  assert.match(page.html, /<div class="table-wrap" tabindex="0" role="region"/, 'the scroller is keyboard reachable');
});

test('the about index says that it continues sideways on a phone', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/docs/docs.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /\.about-index ol \{[\s\S]{0,200}?padding-right: 1\.5rem;[\s\S]{0,200}?mask-image: linear-gradient/,
    'the scroll row has end padding and a fade at the edge that still has more'
  );
});

test('the About nav keeps its four links together on a phone', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/docs/docs.css', import.meta.url), 'utf8');
  assert.match(css, /\.about-nav \{ gap: 0\.85rem; \}/, 'the phone gap is tight enough for one row');
});

test('the guide prints as a document, not as the site around it', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/docs/docs.css', import.meta.url), 'utf8');
  const print = css.slice(css.indexOf('@media print'));
  assert.match(print, /\.bar, \.side, \.pager, footer \{ display: none; \}/, 'navigation is not ink');
  assert.match(print, /body \{ background: #fff; color: #000; \}/, 'black on white');
  assert.match(print, /a\[href\^="http"\]::after \{ content: " \(" attr\(href\) "\)"/, 'a printed link shows where it went');
});

test('a table is a block with its own sideways scroller, not a paragraph', () => {
  const page = docsPage('/docs/collected');
  assert.match(page.html, /<div class="table-wrap"><table>/);
  assert.match(page.html, /<\/table><\/div>/);
  assert.doesNotMatch(page.html, /<p>\s*<table/, 'a table inside a paragraph is invalid and escapes the text column');
  assert.ok(page.html.includes('.table-wrap') === false, 'the rule lives in the stylesheet');
});

test('Enter in an empty guide search does not jump to another page', async () => {
  const { readFileSync } = await import('node:fs');
  const js = readFileSync(new URL('../public/docs/docs.js', import.meta.url), 'utf8');
  assert.match(js, /if \(field\.value\.trim\(\) === ''\) return;/, 'an empty field asks nothing');
});

test('the rules page says a path rule covers what is under it', () => {
  const page = docsPage('/docs/rules');
  assert.match(page.html, /A path rule covers that path and everything under it/);
  assert.match(page.html, /a trailing slash is not part of the rule/);
});

test('the releases page names the build and points at its GitHub release', async () => {
  const { EXTENSION_RELEASE } = await import('../src/docs.js');
  const { readFileSync, readdirSync, existsSync } = await import('node:fs');

  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, EXTENSION_RELEASE.version, 'the page names the version the folder declares');
  assert.equal(EXTENSION_RELEASE.file, `bookmarks-extension-${EXTENSION_RELEASE.version}.zip`);
  assert.equal(EXTENSION_RELEASE.tag, `extension-v${EXTENSION_RELEASE.version}`);

  /* The parcel is a GitHub release asset, not a file committed under public/. */
  assert.equal(EXTENSION_RELEASE.page, `https://github.com/Aravinth-Earth/bookmarks/releases/tag/${EXTENSION_RELEASE.tag}`);
  assert.equal(
    EXTENSION_RELEASE.download,
    `https://github.com/Aravinth-Earth/bookmarks/releases/download/${EXTENSION_RELEASE.tag}/${EXTENSION_RELEASE.file}`
  );
  const releasesDir = new URL('../public/releases/', import.meta.url);
  if (existsSync(releasesDir)) {
    assert.deepEqual(readdirSync(releasesDir).filter((name) => name.endsWith('.zip')), [], 'no zip is kept in the repository');
  }

  const page = docsPage('/docs/releases');
  assert.ok(page);
  assert.match(page.html, new RegExp(`href="${EXTENSION_RELEASE.download.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(page.html, /GitHub release/);
  assert.match(page.html, /download/);
  assert.match(page.html, new RegExp(EXTENSION_RELEASE.sha256));
  assert.match(page.html, /Load unpacked/);
  assert.equal(page.canonical, '/docs/releases');
});

test('the releases page gives one install path per browser family', async () => {
  const { FIREFOX_RELEASE } = await import('../src/docs.js');
  const manifest = JSON.parse(
    (await import('node:fs')).readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8')
  );
  const page = docsPage('/docs/releases');

  assert.ok(page);
  assert.equal(FIREFOX_RELEASE.version, manifest.version);
  assert.equal(FIREFOX_RELEASE.file, `bookmarks-extension-firefox-${manifest.version}.zip`);
  assert.equal(FIREFOX_RELEASE.listing, 'https://addons.mozilla.org/addon/bookmarks-collected-links/');
  assert.ok(page.html.includes(`href="${FIREFOX_RELEASE.download}"`), 'the page links the Firefox parcel on the same release');
  assert.ok(page.html.includes(`href="${FIREFOX_RELEASE.listing}"`), 'the page links the published Firefox add-on');

  assert.match(page.html, /Chromium-based desktop browsers/);
  assert.match(page.html, /Chrome, Brave and Edge/);
  assert.match(page.html, /Firefox desktop 115 or newer/);
  assert.match(page.html, /Install from addons\.mozilla\.org/);
  assert.match(page.html, /about:debugging#\/runtime\/this-firefox/);
  assert.match(page.html, /Load Temporary Add-on/);
  assert.match(page.html, /about:addons/);
  assert.match(page.html, /Permissions/);
  assert.match(page.html, /https:\/\/bookmarks\.332321\.xyz/);
});
