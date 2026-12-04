/**
 * The product introduction is a read-only page on the app's own origin.
 *
 * It is the link the portfolio points at, so it has to exist without a vault, carry both routes out of it (the app
 * and the guide), and never need a script or a key. The Worker must answer it before the asset passthrough.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import { aboutPage } from '../src/about.js';

test('the introduction names both ways out of it, and carries no script', () => {
  const page = aboutPage('/about');
  assert.ok(page);
  assert.equal(page.canonical, '/about');
  assert.match(page.html, /<title>Bookmarks/);
  assert.match(page.html, /href="\/"/, 'the app');
  assert.match(page.html, /href="\/docs"/, 'the guide');
  assert.match(page.html, /href="\/legal\/privacy"/);
  assert.match(page.html, /href="\/legal\/terms"/);
  assert.match(page.html, /src="\/docs\/img\/app-list\.png"/);
  assert.match(page.html, /src="\/docs\/img\/pills\.png"/);
  assert.match(page.html, /src="\/docs\/img\/collected\.png"/);
  assert.match(page.html, /src="\/docs\/img\/rules\.png"/);
  assert.match(page.html, /class="about-index" aria-label="On this page"/, 'a section index for the long story');
  assert.match(page.html, /href="#what-if"/);
  assert.match(page.html, /class="about-flow"/, 'the three boundaries shown side by side');
  assert.equal((page.html.match(/<script/gi) ?? []).length, 0);
});

test('only the two introduction paths exist', () => {
  assert.ok(aboutPage('/about/'));
  assert.equal(aboutPage('/about/nope'), null);
  assert.equal(aboutPage('/'), null);
});

test('the Worker serves the introduction with its own headers, before the assets', async () => {
  const env = {
    ASSETS: {
      fetch: async () => {
        throw new Error('the introduction must not fall through to the app shell');
      }
    }
  };
  for (const path of ['/about', '/about/']) {
    const response = await worker.fetch(new Request(`https://bookmarks.332321.xyz${path}`), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('x-robots-tag'), 'index, follow');
    assert.match(response.headers.get('link'), /rel="canonical"$/);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
    assert.match(await response.text(), /href="\/docs"/);
  }
});
