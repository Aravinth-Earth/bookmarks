/**
 * Language on the server-rendered pages and the two dictionaries.
 *
 * The browser's own language list is what picks Tamil; English stays the default for everyone
 * else. The page translator keeps tags and links intact, and a missing entry falls back to the
 * English text rather than to an empty string.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { localeFor, localisePage } from '../src/i18n.js';
import tamil from '../src/locales/ta.json' with { type: 'json' };
import { aboutPage } from '../src/about.js';
import { docsPage } from '../src/docs.js';
import { legalPage } from '../src/legal.js';
import { languageFromList } from '../public/i18n.js';

function request(header) {
  return new Request('https://bookmarks.332321.xyz/about', {
    headers: header ? { 'accept-language': header } : {}
  });
}

test('the browser language list selects Tamil, and English is the default', () => {
  const url = new URL('https://bookmarks.332321.xyz/about');
  assert.equal(localeFor(request('ta'), url), 'ta', 'Tamil alone');
  assert.equal(localeFor(request('ta-IN,ta;q=0.9,en;q=0.8'), url), 'ta', 'Tamil first');
  assert.equal(localeFor(request('en-US,en;q=0.9'), url), 'en', 'English first');
  assert.equal(localeFor(request('ta;q=0.5,en;q=0.9'), url), 'en', 'the higher weight wins');
  assert.equal(localeFor(request('fr-FR,fr;q=0.9'), url), 'en', 'an unsupported language falls to English');
  assert.equal(localeFor(request('en-US'), new URL('https://bookmarks.332321.xyz/about?lang=ta')), 'ta', 'query overrides');
  assert.equal(localeFor(request('ta'), new URL('https://bookmarks.332321.xyz/about?lang=en')), 'en', 'and back');
});

test('the browser language list picks Tamil for the app too', () => {
  assert.equal(languageFromList(['ta-IN', 'ta', 'en-US']), 'ta', 'Tamil ahead of English');
  assert.equal(languageFromList(['en-US', 'en', 'ta']), 'en', 'English ahead of Tamil');
  assert.equal(languageFromList(['fr-FR', 'ta']), 'ta', 'the first supported language wins');
  assert.equal(languageFromList(['fr-FR']), 'en', 'English is the default');
});

test('a Worker page in Tamil keeps its markup and links and sets lang', () => {
  const about = localisePage(aboutPage('/about').html, 'ta');
  assert.match(about, /<html lang="ta">/);
  assert.match(about, /href="\/docs"/, 'links stay comparable');
  assert.match(about, /<h1[^>]*>[\u0B80-\u0BFF]/, 'the heading is in Tamil');
  const english = localisePage(aboutPage('/about').html, 'en');
  assert.equal(english, aboutPage('/about').html, 'English comes back byte for byte');

  const docs = localisePage(docsPage('/docs/start').html, 'ta');
  assert.match(docs, /<html lang="ta">/);
  assert.match(docs, /placeholder="[\u0B80-\u0BFF]/, 'the search field placeholder is translated');
  assert.match(docs, /href="\/docs\/sync"/, 'in-page links stay');

  const legal = localisePage(legalPage('/legal/privacy').html, 'ta');
  assert.match(legal, /<html lang="ta">/);
  assert.match(legal, /href="\/legal\/terms"/, 'the legal navigation stays');
});

test('the extension privacy page translates like the other pages', () => {
  const source = readFileSync(new URL('../public/privacy/index.html', import.meta.url), 'utf8');
  const page = localisePage(source, 'ta');
  assert.match(page, /<html lang="ta">/);
  assert.match(page, /<h1>[\u0B80-\u0BFF]/, 'the title is in Tamil');
  assert.match(page, /<code>#fragment<\/code>/, 'code is kept as written');
});

test('the Tamil dictionaries are loaded and complete enough to matter', async () => {
  assert.ok(Object.keys(tamil.html).length > 400, 'the page dictionary is there');
  assert.ok(Object.keys(tamil.attrs).length > 400, 'the attribute lookup shares the same text');
  const entries = Object.entries(tamil.html);
  const empty = entries.filter(([, value]) => typeof value !== 'string' || value.trim() === '');
  assert.deepEqual(empty, [], 'no empty translations');
  const withoutTamil = entries.filter(([, value]) => !/[\u0B80-\u0BFF]/.test(value));
  assert.deepEqual(withoutTamil, [], 'every translated block carries Tamil');

  const client = JSON.parse(readFileSync(new URL('../public/locales/ta.json', import.meta.url), 'utf8'));
  assert.ok(Object.keys(client.messages).length > 500, 'the app dictionary is there');
  assert.ok(Object.keys(client.templates).length > 100, 'and its templates');
  assert.match(client.messages['Delete this vault from this browser?'], /[\u0B80-\u0BFF]/);
});

test('attribute rewriting is linear and leaves untouched tags byte for byte', async () => {
  const { translateAttributes } = await import('../src/html-i18n.js');
  assert.equal(translateAttributes('<a href="/x" title="Hi">', { Hi: 'வணக்கம்' }), '<a href="/x" title="வணக்கம்">');
  assert.equal(
    translateAttributes('<span>text</span> <input id="q" placeholder="Search the guide" disabled>', { 'Search the guide': 'தேடு' }),
    '<span>text</span> <input id="q" placeholder="தேடு" disabled>'
  );
  assert.equal(translateAttributes('<A disabled alt="x">', {}), '<A disabled alt="x">');
  const adversarial = '<A ' + '!= "" '.repeat(5000) + 'X';
  const started = process.hrtime.bigint();
  translateAttributes(adversarial, { alt: 'x' });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 250, `adversarial tag took ${elapsedMs}ms`);
});
