/**
 * Privacy and terms are read-only pages on the app's own origin.
 *
 * The product has three different boundaries — local vault, optional hosted sync, optional extension — and the test
 * makes sure each page names all three rather than collapsing them into one claim.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import { LEGAL_PAGES, legalPage } from '../src/legal.js';

const layers = ['Local vault', 'Hosted sync', 'Extension'];

test('privacy states each layer and what it keeps', () => {
  const page = legalPage('/legal/privacy');
  assert.ok(page);
  assert.equal(page.canonical, '/legal/privacy');
  for (const layer of layers) assert.match(page.html, new RegExp(layer));
  assert.match(page.html, /no payment details are collected by this service/i);
  assert.match(page.html, /history permission is requested only when you press/i);
  assert.equal((page.html.match(/<script/gi) ?? []).length, 0);
  assert.match(page.html, /href="\/legal\/terms"/);
});

test('terms state the phrase, free local use and the optional hosted copy', () => {
  const page = legalPage('/legal/terms');
  assert.ok(page);
  assert.equal(page.canonical, '/legal/terms');
  assert.match(page.html, /no sign-up form/i);
  assert.match(page.html, /local vault is free for everyone/i);
  assert.match(page.html, /no warranty/i);
  assert.match(page.html, /href="\/legal\/privacy"/);
});

test('the legal index lists every page and an unknown path is not one', () => {
  const index = legalPage('/legal');
  assert.ok(index);
  for (const page of LEGAL_PAGES) assert.match(index.html, new RegExp(`href="/legal/${page.slug}"`));
  assert.equal(legalPage('/legal/nope'), null);
  assert.equal(legalPage('/legal/privacy/extra'), null);
});

test('the Worker serves legal pages before the asset passthrough', async () => {
  const env = {
    ASSETS: {
      fetch: async () => {
        throw new Error('a legal page must not fall through to the app shell');
      }
    }
  };
  for (const path of ['/legal', '/legal/privacy', '/legal/terms']) {
    const response = await worker.fetch(new Request(`https://bookmarks.332321.xyz${path}`), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('x-robots-tag'), 'index, follow');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
  }
});
