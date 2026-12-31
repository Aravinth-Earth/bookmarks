/**
 * The Worker's own routing: the account path and the asset passthrough.
 *
 * The Durable Object has its own tests; this file covers the layer in front of it. There is no
 * public admin route: an account is created by the first sync that names it, the Registry caps
 * how many may exist, and the object's operator routes are refused before dispatch so only a
 * bound Worker can read them.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker, { copyRoom } from '../src/index.js';
import { MAX_SMALL_BODY, MAX_VAULT_BODY } from '../src/vault.js';
import { parsed, quiet, withEvents } from './logs.mjs';
import { withFetch, dnsQueries } from './dns.mjs';

/* The proxy refusals here are about routing and destinations; their event lines are tested in
   events.test.mjs. */
quiet();

/* Synthetic fixtures: no account that exists anywhere is named by this file. */
const ACCOUNT = 'A'.repeat(22);
const AUTH_SECRET = 'A'.repeat(43);

/* `registry` is optional on purpose: with it absent there is no REGISTRY binding, which is the path
   every test above this one asserts — the edge asks nothing and forwards exactly as it always did.
   Present, it is the cap's object: `{ exists, room }` is what it answers, `throws` makes it
   unreachable. */
function harness({ doStatus = 201, doBody = { ok: true }, registry } = {}) {
  const calls = [];
  const asked = [];
  const env = {
    VAULTS: {
      idFromName: (name) => ({ name }),
      get: (id) => ({
        fetch: async (request) => {
          const body = request.method === 'GET' ? null : await request.clone().text();
          calls.push({
            name: id.name,
            path: new URL(request.url).pathname,
            url: request.url,
            method: request.method,
            body
          });
          return new Response(JSON.stringify(doBody), {
            status: doStatus,
            headers: { 'content-type': 'application/json' }
          });
        }
      })
    },
    ASSETS: {
      fetch: async () =>
        new Response('<!doctype html><title>app</title>', {
          headers: { 'content-type': 'text/html' }
        })
    }
  };

  if (registry) {
    env.REGISTRY = {
      idFromName: (name) => ({ name }),
      get: (id) => ({
        fetch: async (request) => {
          asked.push({
            name: id.name,
            path: new URL(request.url).pathname,
            account: new URL(request.url).searchParams.get('account')
          });
          if (registry.throws) throw new Error('the registry is unreachable');

          return new Response(JSON.stringify({ exists: registry.exists, room: registry.room }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      })
    };
  }

  return { env, calls, asked };
}

function api(path, options = {}) {
  return new Request(`https://bookmarks.332321.xyz/api${path}`, options);
}

test('health answers without any credential', async () => {
  const response = await worker.fetch(api('/health'), harness().env);
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.deepEqual(body, { ok: true }, 'liveness only; the version is not a public endpoint');
});

test('security.txt is served at the well-known address', async () => {
  const response = await worker.fetch(
    new Request('https://bookmarks.332321.xyz/.well-known/security.txt'),
    harness().env
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');

  const body = await response.text();
  assert.match(body, /^Contact: mailto:/m);
  assert.match(body, /^Expires: \d{4}-\d{2}-\d{2}/m);
  assert.match(body, /^Canonical: https:\/\/bookmarks\.332321\.xyz\/\.well-known\/security\.txt$/m);
});

test('health is a read, and any other verb is told to use GET', async () => {
  const { env, calls } = harness();
  const response = await worker.fetch(api('/health', { method: 'POST' }), env);

  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
  assert.equal(calls.length, 0, 'nothing behind the route was asked');
});

test('the dev-only invite mint is absent unless E2E is set', async () => {
  const asked = [];
  const registry = {
    idFromName: (name) => ({ name }),
    get: () => ({
      fetch: async (request) => {
        asked.push(new URL(request.url).pathname);
        return Response.json({ codes: ['code-one'] });
      }
    })
  };

  const off = await worker.fetch(api('/e2e/invite', { method: 'POST' }), { REGISTRY: registry });
  assert.equal(off.status, 404);
  assert.deepEqual(asked, []);

  const on = await worker.fetch(api('/e2e/invite', { method: 'POST' }), { E2E: 'true', REGISTRY: registry });
  assert.equal(on.status, 200);
  assert.deepEqual(await on.json(), { code: 'code-one' });
  assert.deepEqual(asked, ['/invites/new']);

  const read = await worker.fetch(api('/e2e/invite'), { E2E: 'true', REGISTRY: registry });
  assert.equal(read.status, 405);
});

test('there is no admin route to create accounts', async () => {
  const { env, calls } = harness();
  const response = await worker.fetch(
    api('/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: ACCOUNT, authSecret: AUTH_SECRET })
    }),
    env
  );

  assert.equal(response.status, 404);
  assert.equal(calls.length, 0);
});

test('a first sync creates its account by reaching that object', async () => {
  const { env, calls } = harness({ doStatus: 201, doBody: { ok: true } });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: ACCOUNT, authSecret: AUTH_SECRET })
    }),
    env
  );

  assert.equal(response.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, ACCOUNT);
  assert.equal(calls[0].path, '/account');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].body), { accountId: ACCOUNT, authSecret: AUTH_SECRET });
});

test('account paths are forwarded to that account and nothing else', async () => {
  const { env, calls } = harness({ doStatus: 200, doBody: { nonce: 'abc' } });
  const response = await worker.fetch(api(`/a/${ACCOUNT}/challenge`, { method: 'POST' }), env);

  assert.equal(response.status, 200);
  assert.equal(calls[0].name, ACCOUNT);
  assert.equal(calls[0].path, '/challenge');
});

test('a change feed keeps its query when it is forwarded', async () => {
  const { env, calls } = harness({ doStatus: 200, doBody: { seq: 9, rows: [] } });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/changes?since=4&limit=2`, { method: 'GET' }),
    env
  );

  assert.equal(response.status, 200);
  assert.equal(calls[0].path, '/changes');
  assert.equal(new URL(calls[0].url).search, '?since=4&limit=2');
});

/* Naming a Durable Object creates it, so the id is put to the Registry before that happens. The
   Registry is the cap's object and answers two booleans: whether the id was ever reserved, and
   whether there is room for another account. */

test('an id the registry never reserved is refused before any object is made', async () => {
  for (const path of [`/a/${ACCOUNT}/challenge`, `/a/${ACCOUNT}/vault`, `/a/${ACCOUNT}/status`]) {
    const { env, calls, asked } = harness({ registry: { exists: false, room: true } });
    const response = await worker.fetch(api(path), env);

    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: 'no_account' }, path);
    assert.equal(calls.length, 0, `${path} never reaches the runtime, so nothing is minted`);

    assert.equal(asked.length, 1, path);
    assert.equal(asked[0].path, '/exists');
    assert.equal(asked[0].account, ACCOUNT);
    assert.equal(asked[0].name, 'registry');
  }
});

test('a reserved id is forwarded exactly as it was, path and body unchanged', async () => {
  const { env, calls } = harness({ registry: { exists: true, room: true }, doStatus: 200, doBody: { nonce: 'abc' } });
  const body = JSON.stringify({ challenge: 'abc', signature: 'def' });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { nonce: 'abc' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, ACCOUNT);
  assert.equal(calls[0].path, '/challenge');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body, body);
});

test('an unknown id asking to be created with no room left is refused as full, unmade', async () => {
  const { env, calls } = harness({ registry: { exists: false, room: false } });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: ACCOUNT, authSecret: AUTH_SECRET })
    }),
    env
  );

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: 'full' });
  assert.equal(calls.length, 0, 'no object is made just to be told the server is full');
});

test('an unknown id with room to spare still creates its account', async () => {
  const { env, calls } = harness({ registry: { exists: false, room: true }, doStatus: 201 });
  const body = JSON.stringify({ accountId: ACCOUNT, authSecret: AUTH_SECRET });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body
    }),
    env
  );

  assert.equal(response.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/account');
  assert.equal(calls[0].body, body, 'creation still reserves the slot, in the object that owns the cap');
});

test('a reserved id is forwarded even when the cap is full', async () => {
  const { env, calls } = harness({ registry: { exists: true, room: false }, doStatus: 200, doBody: { ok: true } });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: ACCOUNT })
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1, 'an account that exists is never refused by the cap');
  assert.equal(calls[0].path, '/account');
});

test('a registry that cannot answer lets the request through, unchanged', async () => {
  const { env, calls, asked } = harness({ registry: { throws: true }, doStatus: 200, doBody: { nonce: 'abc' } });
  const response = await worker.fetch(api(`/a/${ACCOUNT}/challenge`, { method: 'POST' }), env);

  assert.equal(response.status, 200);
  assert.equal(asked.length, 1, 'it was asked');
  assert.equal(calls.length, 1, 'and the object still decided');
  assert.equal(calls[0].path, '/challenge');
});

test('the object operator routes do not exist on the public API', async () => {
  for (const path of [
    `/a/${ACCOUNT}/admin-stats`,
    `/a/${ACCOUNT}/admin-stats?all=1`,
    `/a/${ACCOUNT}/admin-list`,
    `/a/${ACCOUNT}/admin-disable`,
    `/a/${ACCOUNT}/admin-enable`,
    `/a/${ACCOUNT}/admin-delete`
  ]) {
    const { env, calls } = harness();
    const response = await worker.fetch(api(path), env);

    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: 'not_found' });
    assert.equal(calls.length, 0, `${path} never reaches the object`);
  }

  /* The refusal is not a method check: a write to an operator path is a 404 as well. */
  const { env, calls } = harness();
  const posted = await worker.fetch(
    api(`/a/${ACCOUNT}/admin-stats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anything: true })
    }),
    env
  );
  assert.equal(posted.status, 404);
  assert.equal(calls.length, 0);
});

test('an account path with a malformed id is refused before dispatch', async () => {
  for (const path of ['/a/nope/challenge', '/a/short/vault', `/a/${ACCOUNT}`]) {
    const { env, calls } = harness();
    const response = await worker.fetch(api(path), env);
    assert.ok(response.status === 400 || response.status === 404, `${path} -> ${response.status}`);
    assert.equal(calls.length, 0, path);
  }
});

/* A sixty-four character id is the one a public key commits to, and it names an object exactly like
   the twenty-two character id does. Neither shape is special-cased at the edge. */
test('a committed id is routed to its object, and a malformed one still is not', async () => {
  const committed = '0123456789abcdef'.repeat(4);

  const { env, calls } = harness({ doStatus: 200, doBody: { nonce: 'abc' } });
  const response = await worker.fetch(api(`/a/${committed}/challenge`, { method: 'POST' }), env);

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, committed, 'the object is named by the committed id');
  assert.equal(calls[0].path, '/challenge');

  /* The legacy shape is untouched. */
  const legacy = harness({ doStatus: 200, doBody: { nonce: 'abc' } });
  const legacyResponse = await worker.fetch(api(`/a/${ACCOUNT}/challenge`, { method: 'POST' }), legacy.env);
  assert.equal(legacyResponse.status, 200);
  assert.equal(legacy.calls[0].name, ACCOUNT);

  /* Sixty-four characters is not enough: the id has to be lowercase hex. */
  for (const path of [`/a/${'A'.repeat(64)}/challenge`, `/a/${'a'.repeat(63)}!/challenge`]) {
    const refused = harness();
    const answer = await worker.fetch(api(path), refused.env);
    assert.equal(answer.status, 400, path);
    assert.deepEqual(await answer.json(), { error: 'bad_account' });
    assert.equal(refused.calls.length, 0, path);
  }
});

test('an unknown API path is a 404', async () => {
  const response = await worker.fetch(api('/nothing'), harness().env);
  assert.equal(response.status, 404);
});

test('the app is served at the root through the assets binding with the security headers', async () => {
  const response = await worker.fetch(
    new Request('https://bookmarks.332321.xyz/'),
    harness().env
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(await response.text(), /title>app/);
});

/* `/index.html` and `/` are the same document. Workers Assets would answer the first with a 307
   to the second; asking for the root instead keeps the answer a 200 and keeps the offline
   shell's copy from being a redirect. */
test('/index.html is served as the root document, not redirected', async () => {
  const asked = [];
  const env = {
    ASSETS: {
      fetch: async (request) => {
        asked.push(new URL(request.url).pathname);
        return new Response('<!doctype html><title>app</title>', {
          headers: { 'content-type': 'text/html' }
        });
      }
    }
  };

  const response = await worker.fetch(new Request('https://bookmarks.332321.xyz/index.html'), env);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /title>app/);
  assert.deepEqual(asked, ['/']);
});

/* The app is the whole of its origin, so there is no path to redirect: `/` is served, and every
   other path is an asset or the Worker's own 404. Nothing stands in for an address the app used
   to answer on — a redirect would keep the old one alive, which is the opposite of retiring it. */
test('the app is routed on one host and one path set, and no other', async () => {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const patterns = [...config.matchAll(/^pattern = "([^"]+)"$/gm)].map((match) => match[1]);

  assert.deepEqual(patterns, ['bookmarks.332321.xyz/*', 'bookmarks.332321.xyz']);

  /* An asset served before the Worker would reach the browser without the headers this file sets. */
  assert.match(config, /^run_worker_first = true$/m);
});

/* The routes are not the whole deployment surface. A Worker is also published at
   `<name>.<subdomain>.workers.dev` unless `workers_dev` says otherwise, and every uploaded version
   can be answered at `<version>-<name>.<subdomain>.workers.dev` when `preview_urls` is on. Either
   one serves this app on a second origin, and because the vault lives in that origin's storage, the
   same phrase opened there is a second, empty vault. Both switches are stated in the configuration
   rather than left to a default, so a change of default cannot open a host this design has not
   spoken about. */
test('the deployment publishes no host beside the app\'s own', () => {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');

  assert.match(config, /^workers_dev = false$/m, 'workers_dev would answer on <name>.<subdomain>.workers.dev');
  assert.match(config, /^preview_urls = false$/m, 'preview_urls would answer on <version>-<name>.<subdomain>.workers.dev');
});

/* The asset tree is not only bytes: a header rule beside it can add or replace the headers of every
   asset response, and the Worker used to forward that response's headers wholesale. What reaches
   the browser is then not what this file set. The response is built from the representation
   metadata a reader needs and from the Worker's own headers, so a rule at the asset layer cannot
   put a policy, a CORS grant or a year-long cache on the app. */
test('every answer class leaves through the same policy', async () => {
  /* One case per class the Worker can answer with: an asset, the page, a JSON success, a JSON refusal, a wrong verb and
     the 404 document. Each must carry the policy, the framing header, nosniff and the filter that is deliberately off —
     the point of the boundary is that a class composing its own headers cannot leave without them. */
  const { env } = harness();
  const answers = {
    asset: await worker.fetch(new Request('https://bookmarks.332321.xyz/app.js'), env),
    api: await worker.fetch(new Request('https://bookmarks.332321.xyz/api/health'), env),
    refusal: await worker.fetch(
      new Request('https://bookmarks.332321.xyz/api/icon?h=abc', { headers: { 'x-icon-host': 'printer.local' } }),
      env
    ),
    wrongVerb: await worker.fetch(new Request('https://bookmarks.332321.xyz/api/health', { method: 'POST' }), env),
    missing: await worker.fetch(new Request('https://bookmarks.332321.xyz/no-such-page'), env)
  };

  for (const [name, response] of Object.entries(answers)) {
    assert.ok(response, `${name} answers`);
    assert.match(
      response.headers.get('content-security-policy') ?? '',
      /frame-ancestors 'none'/,
      `${name} carries the policy`
    );
    assert.equal(response.headers.get('x-frame-options'), 'DENY', `${name} states the framing`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${name} states nosniff`);
    assert.equal(response.headers.get('x-xss-protection'), '0', `${name} refuses the legacy filter`);
  }
});

test('a header set beside the assets does not reach the browser', async () => {
  const env = {
    ASSETS: {
      fetch: async () =>
        new Response('<!doctype html><title>app</title>', {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            etag: '"app-v1"',
            'content-length': '31',
            'cache-control': 'public, max-age=31536000, immutable',
            'access-control-allow-origin': '*',
            'x-frame-options': 'SAMEORIGIN',
            'content-security-policy': "default-src *; frame-ancestors *"
          }
        })
    }
  };

  const response = await worker.fetch(new Request('https://bookmarks.332321.xyz/'), env);

  assert.equal(response.headers.get('access-control-allow-origin'), null);
  /* The asset rule's weaker value is replaced, not merely dropped: the Worker states the policy, and this is the line
     the browser reads. */
  assert.equal(response.headers.get('x-frame-options'), 'DENY');

  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /default-src 'self'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /\*/);

  assert.equal(response.headers.get('cache-control'), 'public, max-age=0, must-revalidate');

  /* The representation still arrives: a browser can read it and revalidate it. */
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('content-length'), '31');
  assert.equal(response.headers.get('etag'), '"app-v1"');
});

/* The 404 is the Worker's own document, so its headers are the Worker's too: the asset response's
   length and validators describe a body that is no longer sent. */
test('the 404 page carries the Worker\'s headers, not the asset response\'s', async () => {
  const env = {
    ASSETS: {
      fetch: async () =>
        new Response('not found', {
          status: 404,
          headers: {
            'content-type': 'text/plain',
            'content-length': '9',
            etag: '"missing"',
            'access-control-allow-origin': '*'
          }
        })
    }
  };

  const response = await worker.fetch(new Request('https://bookmarks.332321.xyz/gone'), env);

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-length'), null, 'the asset body\'s length is not the page\'s');
  assert.equal(response.headers.get('etag'), null);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
});

/* An unknown path is answered by the asset tree's 404, which the Worker turns into its own page:
   there is no directory under `public/` for anything else, so nothing is served by accident. */
test("an unknown path is the app's own 404 page, not redirected", async () => {
  const asked = [];
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        asked.push(pathname);
        if (pathname === '/') {
          return new Response('<!doctype html><title>app</title>', {
            headers: { 'content-type': 'text/html' }
          });
        }
        return new Response('not found', {
          status: 404,
          headers: { 'content-type': 'text/plain' }
        });
      }
    }
  };

  for (const host of ['bookmarks.332321.xyz']) {
    for (const path of ['/preview', '/preview/', '/w/preview']) {
      const response = await worker.fetch(new Request(`https://${host}${path}`), env);

      assert.equal(response.status, 404, `${host}${path}`);
      assert.equal(response.headers.get('location'), null, `${host}${path} is not redirected`);

      const body = await response.text();
      assert.match(body, /Not found/, `${host}${path} gets the app's 404 page`);
      assert.doesNotMatch(body, /title>app/, `${host}${path} is not the app`);
      assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
      assert.equal(asked.at(-1), path, `${host}${path} reaches the assets unchanged`);
    }
  }

  /* The path the loop above must not be confused with. */
  const root = await worker.fetch(new Request('https://bookmarks.332321.xyz/'), env);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /title>app/);
});

/* --------------------------------------------------------------- icon service */

const ICON_HOST = 'example.com';
const ICON_HASH = createHash('sha256').update(ICON_HOST).digest('base64url');

function iconRequest({ host = ICON_HOST, hash = ICON_HASH, method = 'GET' } = {}) {
  return new Request(`https://bookmarks.332321.xyz/api/icon?h=${hash}`, {
    method,
    headers: host ? { 'x-icon-host': host } : {}
  });
}

test('the icon service answers a refused host quietly and a broken request loudly', async () => {
  /* A host the person typed — a private address, a local name, a malformed one — is a question the page asked and was
     answered. It is a 204 with the reason in a header, so the console stays quiet for an ordinary bookmark. */
  for (const host of [
    '127.0.0.1',
    'localhost',
    'EXAMPLE.com',
    'example.com:8443',
    'exa mple.com',
    '-bad.com',
    'a..b.com'
  ]) {
    const response = await worker.fetch(iconRequest({ host }), harness().env);
    assert.equal(response.status, 204, JSON.stringify(host));
    assert.ok(response.headers.get('x-proxy-reason'), `${host} says why`);
  }

  /* No host at all, and a hash that does not belong to its host, are bugs or tampers: this page produces neither. */
  const noHost = await worker.fetch(
    new Request('https://bookmarks.332321.xyz/api/icon?h=x'),
    harness().env
  );
  assert.equal(noHost.status, 400);

  const wrongHash = await worker.fetch(iconRequest({ hash: 'a'.repeat(43) }), harness().env);
  assert.equal(wrongHash.status, 400);
});

test('a valid icon request asks that host only for its favicon', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const asked = [];

  const response = await withFetch(
    async (url) => {
      asked.push(url);
      return new Response(bytes, {
        headers: { 'content-type': 'image/png', 'content-length': '4' }
      });
    },
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(response.headers.get('cache-control'), /public|max-age/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(asked, ['https://example.com/favicon.ico']);
});

test('a non-image, an oversized icon and a missing one are each refused', async () => {
  const html = await withFetch(
    async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    () => worker.fetch(iconRequest(), harness().env)
  );
  assert.equal(html.status, 204, 'a page that is not an image ends as "no icon", which is an answer');

  const declared = await withFetch(
    async () =>
      new Response(new Uint8Array(4), {
        headers: { 'content-type': 'image/png', 'content-length': '600000' }
      }),
    () => worker.fetch(iconRequest(), harness().env)
  );
  assert.equal(declared.status, 413);

  const streamed = await withFetch(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let at = 0; at < 600; at += 1) controller.enqueue(new Uint8Array(1024));
            controller.close();
          }
        }),
        { headers: { 'content-type': 'image/png' } }
      ),
    () => worker.fetch(iconRequest(), harness().env)
  );
  assert.equal(streamed.status, 413, 'a body with no declared length is capped while read');

  const missing = await withFetch(
    async () => new Response(null, { status: 404 }),
    () => worker.fetch(iconRequest(), harness().env)
  );
  assert.equal(missing.status, 204, 'no icon is an answer, not a console error');
  assert.match(missing.headers.get('cache-control'), /max-age=600/);
});

test('a chunk larger than the cap leaves only the room under it in the destination', () => {
  const max = 64 * 1024;
  const destination = new Uint8Array(max);
  const chunk = new Uint8Array(4 * 1024 * 1024).fill(0xab);

  const { copied, exceeded } = copyRoom(destination, chunk, 0, max);

  assert.equal(copied, max, 'the chunk is cut to the room, not kept at its own size');
  assert.equal(exceeded, true, 'the overshoot is reported so the source can be cancelled');
  assert.equal(destination.byteLength, max);
  assert.equal(
    destination.every((byte) => byte === 0xab),
    true,
    'every byte of the destination is one of the copied bytes, and nothing else was kept'
  );
});

test('a chunk that fits is copied whole and the next one starts at the offset it left', () => {
  const max = 64 * 1024;
  const destination = new Uint8Array(max);
  const first = new Uint8Array(1000).fill(1);
  const second = new Uint8Array(500).fill(2);

  const one = copyRoom(destination, first, 0, max);
  assert.deepEqual(one, { copied: 1000, exceeded: false });

  const two = copyRoom(destination, second, one.copied, max);
  assert.deepEqual(two, { copied: 500, exceeded: false });

  assert.deepEqual(destination.subarray(0, 1000), first);
  assert.deepEqual(destination.subarray(1000, 1500), second);
  assert.equal(destination.subarray(1500).some((byte) => byte !== 0), false);
});

test('an icon whose first chunk is larger than the cap is refused and its reader cancelled', async () => {
  const max = 64 * 1024;
  let cancelled = 0;
  let reads = 0;
  const chunk = new Uint8Array(max * 64);

  const body = {
    getReader() {
      return {
        read() {
          reads += 1;
          return Promise.resolve({ done: false, value: chunk });
        },
        cancel() {
          cancelled += 1;
          return Promise.resolve();
        }
      };
    }
  };

  const response = await withFetch(
    async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body
    }),
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 413, 'a source past the cap is a refused icon, not a short one');
  assert.equal(reads, 1, 'the first chunk already overshoots, so it is never read past');
  assert.equal(cancelled, 1, 'the reader is cancelled instead of being read to the end');
});

test('an unreachable host is a 502 rather than a crash', async () => {
  const response = await withFetch(
    async () => {
      throw new Error('network down');
    },
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 502);
  assert.match(response.headers.get('cache-control'), /max-age=300/);
});

test('a body that trickles past the timeout is abandoned, not read to the end', { timeout: 10_000 }, async () => {
  /* The host answers 200 with an image type and a length under the cap, then sends one byte at a
     time slower than the timeout. The stream knows nothing of the request's signal, so only the
     read itself can be given up on. */
  const pulls = { count: 0 };
  let cancelled = false;

  const trickle = new ReadableStream(
    {
      pull(controller) {
        return new Promise((resolve) => {
          setTimeout(() => {
            if (cancelled) {
              resolve();
              return;
            }
            pulls.count += 1;
            controller.enqueue(new Uint8Array([0x89]));
            if (pulls.count >= 12) controller.close();
            resolve();
          }, 40);
        });
      },
      cancel() {
        cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );

  const response = await withFetch(
    async () =>
      new Response(trickle, {
        headers: { 'content-type': 'image/png', 'content-length': '16' }
      }),
    () => worker.fetch(iconRequest(), { ...harness().env, ICON_TIMEOUT_MS: '50' })
  );

  assert.equal(response.status, 502, 'a timeout answers as a failure, not a short icon');
  assert.match(response.headers.get('cache-control'), /max-age=300/);

  const atTimeout = pulls.count;
  assert.ok(atTimeout <= 2, `only ${atTimeout} byte(s) were read before giving up`);

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(pulls.count, atTimeout, 'nothing is read from the host after the timeout');
});

test('a page that declares its icon is followed, once', async () => {
  const asked = [];

  const response = await withFetch(
    async (url) => {
      asked.push(url);
      if (url.endsWith('/favicon.ico')) return new Response(null, { status: 404 });
      if (url === `https://${ICON_HOST}/`) {
        return new Response('<html><link rel="icon" href="/art/icon.svg"></html>', {
          headers: { 'content-type': 'text/html' }
        });
      }
      if (url === `https://${ICON_HOST}/art/icon.svg`) {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
          headers: { 'content-type': 'image/svg+xml' }
        });
      }
      throw new Error(`unexpected ${url}`);
    },
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/svg+xml');
  assert.deepEqual(asked, [
    `https://${ICON_HOST}/favicon.ico`,
    `https://${ICON_HOST}/`,
    `https://${ICON_HOST}/art/icon.svg`
  ]);
});

test('a declared icon that fails falls through to the next one the page names', async () => {
  const { asked, implementation } = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: new Response(null, { status: 404 }),
    [`https://${ICON_HOST}/`]: htmlResponse(
      `<html><head>
        <link rel="icon" href="/broken.svg" type="image/svg+xml">
        <link rel="icon" href="/good.png" type="image/png">
      </head></html>`
    ),
    [`https://${ICON_HOST}/broken.svg`]: new Response(null, { status: 404 }),
    [`https://${ICON_HOST}/good.png`]: pngResponse()
  });

  const response = await withFetch(implementation, () =>
    worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(asked, [
    `https://${ICON_HOST}/favicon.ico`,
    `https://${ICON_HOST}/`,
    `https://${ICON_HOST}/broken.svg`,
    `https://${ICON_HOST}/good.png`
  ]);
});

test('a served icon is a download in an opaque origin, never a document on our origin', async () => {
  const response = await withFetch(
    async () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
        headers: { 'content-type': 'image/svg+xml' }
      }),
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-disposition'), 'attachment');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');

  const policy = response.headers.get('content-security-policy') ?? '';
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /sandbox/, 'a document that reached these bytes is sandboxed');
});

test('an icon behind a redirect is followed by hand', async () => {
  const asked = [];

  const response = await withFetch(
    async (url) => {
      asked.push(url);
      if (url === `https://${ICON_HOST}/favicon.ico`) {
        return new Response(null, {
          status: 301,
          headers: { location: `https://www.${ICON_HOST}/favicon.ico` }
        });
      }
      if (url === `https://www.${ICON_HOST}/favicon.ico`) {
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'content-type': 'image/png' }
        });
      }
      throw new Error(`unexpected ${url}`);
    },
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.deepEqual(asked, [
    `https://${ICON_HOST}/favicon.ico`,
    `https://www.${ICON_HOST}/favicon.ico`
  ]);
});

test('a redirect that leaves https is not followed', async () => {
  const response = await withFetch(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://example.com/favicon.ico' }
      }),
    () => worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 204);
});

test('the app answers on its own host and nowhere else', async () => {
  const onApp = await worker.fetch(new Request('https://bookmarks.332321.xyz/'), harness().env);
  assert.equal(onApp.status, 200);

  /* The host that used to carry this app (`b.`), the site's host, and the apex are not routed here any
     more, so this Worker is never asked about them; if it is, it refuses rather than answering with the
     app — including under the old `/w/bookmarks/` path. No redirect stands in for a retired address: one
     origin, one vault. */
  for (const host of ['b.332321.xyz', 'www.332321.xyz', '332321.xyz']) {
    for (const path of ['/', '/w/bookmarks/']) {
      const elsewhere = await worker.fetch(new Request(`https://${host}${path}`), harness().env);
      assert.equal(elsewhere.status, 421, `${host}${path}`);
      assert.deepEqual(await elsewhere.json(), { error: 'wrong_host' });
    }
  }

  /* The dev server is loopback, which is the one other host allowed. */
  const loopback = await worker.fetch(new Request('http://127.0.0.1/'), harness().env);
  assert.equal(loopback.status, 200);
});

/* ------------------------------------------------- the app's own stylesheets */

/* The two stylesheets are in public/css now: the app draws with bytes it ships, so a request for
   one is an asset request and no other origin is involved. The binding below answers from the files
   on disk — what a deploy ships — so the bytes compared here are the vendored bytes. */
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

function assetsFromDisk() {
  return {
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith('/css/')) {
        return new Response(readFileSync(join(PUBLIC_DIR, pathname), 'utf8'), {
          headers: { 'content-type': 'text/css; charset=utf-8' }
        });
      }
      return new Response('<!doctype html><title>app</title>', {
        headers: { 'content-type': 'text/html' }
      });
    }
  };
}

/* A stub that records and refuses: a stylesheet that reaches the network would fail this test by
   name rather than pass by coincidence. */
function noOutbound(asked) {
  return async (url) => {
    asked.push(String(url));
    throw new Error(`the worker fetched ${url}`);
  };
}

test('a stylesheet request is answered by this worker with the bytes it ships', async () => {
  const asked = [];
  const env = { ...harness().env, ASSETS: assetsFromDisk() };

  for (const name of ['tokens.css', 'themes.css']) {
    const response = await withFetch(noOutbound(asked), () =>
      worker.fetch(new Request(`https://bookmarks.332321.xyz/css/${name}`), env)
    );

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/css/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    /* The vendored file itself, not a copy of a copy: the page's tokens are the app's own. */
    assert.equal(await response.text(), readFileSync(join(PUBLIC_DIR, 'css', name), 'utf8'));
  }

  assert.deepEqual(asked, [], 'nothing was fetched from another origin for a stylesheet');
});

test('no request under /css/ leaves this origin, whatever the path and the method', async () => {
  const asked = [];
  const seen = [];
  const env = {
    ...harness().env,
    ASSETS: {
      fetch: async (request) => {
        seen.push(new URL(request.url).pathname);
        return new Response(':root{}', { headers: { 'content-type': 'text/css' } });
      }
    }
  };

  for (const [path, method] of [
    ['/css/tokens.css', 'GET'],
    ['/css/themes.css', 'HEAD'],
    ['/css/tokens.css', 'POST'],
    ['/css/not-shipped.css', 'GET']
  ]) {
    await withFetch(noOutbound(asked), () =>
      worker.fetch(new Request(`https://bookmarks.332321.xyz${path}`, { method }), env)
    );

    /* There is no route of this Worker's own left to answer a /css/ path: it is an asset request,
       handed to the binding unchanged, and a path the app does not ship is the binding's 404. */
    assert.equal(seen.at(-1), path, `${method} ${path} reaches the assets unchanged`);
  }

  assert.deepEqual(asked, [], 'no fetch left the origin for anything under /css/');
});


/* -------------------------------------------------------------- title service */

test('the title route gives up a body that trickles, exactly as the icon route does', { timeout: 10_000 }, async () => {
  /* The same shape the icon case drives: a 200 with an HTML type and a small declared length, then one byte at a
     time slower than the timeout. Without the signal on this fetch the read would run to the end, so this is what
     fails if the title route ever loses it. */
  const pulls = { count: 0 };
  let cancelled = false;

  const trickle = new ReadableStream(
    {
      pull(controller) {
        return new Promise((resolve) => {
          setTimeout(() => {
            if (cancelled) {
              resolve();
              return;
            }
            pulls.count += 1;
            controller.enqueue(new Uint8Array([0x3c]));
            if (pulls.count >= 12) controller.close();
            resolve();
          }, 40);
        });
      },
      cancel() {
        cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );

  const response = await withFetch(
    async () =>
      new Response(trickle, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '64' }
      }),
    () => worker.fetch(titleRequest(), { ...harness().env, ICON_TIMEOUT_MS: '50' })
  );

  assert.equal(response.status, 502, 'a timeout answers as a failure, not a short title');
  const atTimeout = pulls.count;
  assert.ok(atTimeout <= 2, `only ${atTimeout} byte(s) were read before giving up`);

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(pulls.count, atTimeout, 'nothing is read from the host after the timeout');
});

function titleRequest({ host = ICON_HOST, hash = ICON_HASH, method = 'GET' } = {}) {
  return new Request(`https://bookmarks.332321.xyz/api/title?h=${hash}`, {
    method,
    headers: host ? { 'x-page-host': host } : {}
  });
}

test('the title service answers a refused host quietly and a broken request loudly', async () => {
  for (const host of ['127.0.0.1', 'localhost', 'EXAMPLE.com', 'exa mple.com']) {
    const response = await worker.fetch(titleRequest({ host }), harness().env);
    assert.equal(response.status, 204, JSON.stringify(host));
    assert.ok(response.headers.get('x-proxy-reason'), `${host} says why`);
  }

  /* No host header at all is a caller bug, and a wrong hash is a bug or a tamper. Both stay 400. */
  const noHost = await worker.fetch(titleRequest({ host: '' }), harness().env);
  assert.equal(noHost.status, 400);

  const wrongHash = await worker.fetch(titleRequest({ hash: 'a'.repeat(43) }), harness().env);
  assert.equal(wrongHash.status, 400);

  const wrongMethod = await worker.fetch(titleRequest({ method: 'POST' }), harness().env);
  assert.equal(wrongMethod.status, 405);
});

test('the two proxy routes name GET when another verb is used', async () => {
  for (const [label, ask] of [
    ['icon', iconRequest({ method: 'POST' })],
    ['title', titleRequest({ method: 'POST' })]
  ]) {
    const response = await worker.fetch(ask, harness().env);
    assert.equal(response.status, 405, label);
    assert.equal(response.headers.get('allow'), 'GET', `${label} says which verb it answers`);
  }
});

test('a title is read from the page head and answered without a stored copy', async () => {
  const asked = [];
  const response = await withFetch(
    async (url) => {
      asked.push(url);
      return new Response('<html><head><title>Example &amp; Co</title></head><body>…</body></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' }
      });
    },
    () => worker.fetch(titleRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: 'Example & Co' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(response.headers.get('cache-control'), /public|max-age/);
  assert.deepEqual(asked, ['https://example.com/'], 'only the origin is asked, never a path');
});

test('a page larger than the read cap still yields its title, and a page without one misses', async () => {
  const big = `<html><head><title>Big Page</title></head><body>${'x'.repeat(400 * 1024)}</body></html>`;
  const fromBig = await withFetch(
    async () => new Response(big, { headers: { 'content-type': 'text/html' } }),
    () => worker.fetch(titleRequest(), harness().env)
  );
  assert.equal(fromBig.status, 200);
  assert.deepEqual(await fromBig.json(), { title: 'Big Page' });

  const none = await withFetch(
    async () => new Response('<html><head></head></html>', { headers: { 'content-type': 'text/html' } }),
    () => worker.fetch(titleRequest(), harness().env)
  );
  assert.equal(none.status, 204);
  assert.equal(await none.text(), '', 'a 204 carries no body at all');
});

test('a title carries no character that can misrepresent it, and the cap counts characters', async () => {
  /* A right-to-left override, a zero-width space and a control character: each is removed,
     and the characters that spell the name are what is left. */
  const marked = await withFetch(
    async () =>
      new Response('<html><head><title>Safe\u202Eevil\u200B\u0007 Name</title></head></html>', {
        headers: { 'content-type': 'text/html' }
      }),
    () => worker.fetch(titleRequest(), harness().env)
  );
  const { title } = await marked.json();
  assert.equal(title, 'Safeevil Name');
  assert.doesNotMatch(title, /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/);

  /* A hundred and twenty characters, not a hundred and twenty UTF-16 units: the name ends on a
     whole emoji rather than half of one. */
  const emoji = `a${'\u{1f600}'.repeat(150)}`;
  const capped = await withFetch(
    async () =>
      new Response(`<html><head><title>${emoji}</title></head></html>`, {
        headers: { 'content-type': 'text/html' }
      }),
    () => worker.fetch(titleRequest(), harness().env)
  );
  const cappedTitle = (await capped.json()).title;
  assert.equal(Array.from(cappedTitle).length, 120);
  assert.equal(cappedTitle, `a${'\u{1f600}'.repeat(119)}`);
  assert.ok(cappedTitle.isWellFormed(), 'no half of a surrogate pair is stored');
});

test('a title is taken from the head, with comments and script bodies left out', async () => {
  /* Each of the first two is a `<title>` a browser never shows as the page's name, and each
     comes before the real one. */
  const page = `<html><head>
    <script>document.title = '<title>From a script</title>';</script>
    <!-- <title>From a comment</title> -->
    <title>The real name</title>
  </head><body><title>From the body</title></body></html>`;

  const response = await withFetch(
    async () => new Response(page, { headers: { 'content-type': 'text/html' } }),
    () => worker.fetch(titleRequest(), harness().env)
  );
  assert.deepEqual(await response.json(), { title: 'The real name' });

  /* A title that appears only outside the head is not the page's name. */
  const bodyOnly = await withFetch(
    async () =>
      new Response('<html><head></head><body><title>Later</title></body></html>', {
        headers: { 'content-type': 'text/html' }
      }),
    () => worker.fetch(titleRequest(), harness().env)
  );
  assert.equal(bodyOnly.status, 204);
  assert.equal(await bodyOnly.text(), '', 'a 204 carries no body at all');
});

/* ------------------------------------------------- destinations both proxies refuse */

const sha256 = (value) => createHash('sha256').update(value).digest('base64url');

function iconFor(host) {
  return iconRequest({ host, hash: sha256(host) });
}

function titleFor(host) {
  return titleRequest({ host, hash: sha256(host) });
}

const redirectTo = (location) =>
  new Response(null, { status: 302, headers: { location } });

const pngResponse = () =>
  new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
    headers: { 'content-type': 'image/png' }
  });

const htmlResponse = (body) =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

/* A stub that records every URL and insists each one was followed by hand. */
function stubFetch(routes) {
  const asked = [];
  const implementation = async (url, init) => {
    asked.push(String(url));
    assert.equal(init?.redirect, 'manual', `${url} is followed by hand`);
    const route = routes[String(url)];
    if (route === undefined) throw new Error(`unexpected ${url}`);
    return typeof route === 'function' ? route() : route;
  };
  return { asked, implementation };
}

test('both proxies refuse names that lead into a network', async () => {
  /* Refused because the shape is not a DNS name at all. */
  const byShape = ['localhost', '127.0.0.1', '169.254.169.254', '[::1]'];

  /* Refused by name: reserved suffixes, metadata services, wildcard resolvers and a private
     address written inside an otherwise ordinary name. */
  const byName = [
    'printer.local',
    'wiki.internal',
    'metadata.google.internal',
    'metadata.goog',
    'metadata.tencentyun.com',
    'kubernetes.default.svc',
    '127.0.0.1.nip.io',
    '10.0.0.1.sslip.io',
    'app.192.168.1.5.nip.io',
    '10.0.0.1.example.com'
  ];

  for (const host of [...byShape, ...byName]) {
    const expected = byName.includes(host) ? 'blocked_host' : 'bad_host';
    const { asked, implementation } = stubFetch({});

    const icon = await withFetch(implementation, () => worker.fetch(iconFor(host), harness().env));
    assert.equal(icon.status, 204, host);
    assert.equal(icon.headers.get('x-proxy-reason'), expected, host);

    const title = await withFetch(implementation, () =>
      worker.fetch(titleFor(host), harness().env)
    );
    assert.equal(title.status, 204, host);
    assert.equal(title.headers.get('x-proxy-reason'), expected, host);

    assert.deepEqual(asked, [], `${host} is never contacted`);
  }
});

/* Every refused address class, reached through a Location rather than the header. */
const REFUSED_LOCATIONS = [
  'https://127.0.0.1/favicon.ico',
  'https://[::1]/favicon.ico',
  'https://[::ffff:127.0.0.1]/favicon.ico',
  'https://10.1.2.3/favicon.ico',
  'https://172.16.0.9/favicon.ico',
  'https://192.168.0.10/favicon.ico',
  'https://169.254.169.254/latest/meta-data/',
  'https://100.64.0.1/favicon.ico',
  'https://224.0.0.1/favicon.ico',
  'https://0.0.0.0/favicon.ico',
  'https://3232235521/favicon.ico',
  'https://metadata.google.internal/favicon.ico',
  'https://printer.local./favicon.ico',
  'https://10.0.0.1.example.com/favicon.ico',
  'https://127.0.0.1.nip.io/favicon.ico'
];

/* A hop that names a port the caller never named. */
const PORT_LOCATIONS = [
  'https://example.com:8443/favicon.ico',
  'https://example.com:80/favicon.ico',
  'https://example.com:22/',
  'https://example.com:6379/favicon.ico'
];

test('an icon redirect is not followed into a private, loopback or metadata address', async () => {
  for (const location of REFUSED_LOCATIONS) {
    const { asked, implementation } = stubFetch({
      [`https://${ICON_HOST}/favicon.ico`]: redirectTo(location),
      [`https://${ICON_HOST}/`]: redirectTo(location)
    });

    const response = await withFetch(implementation, () =>
      worker.fetch(iconRequest(), harness().env)
    );

    assert.equal(response.status, 204, location);
    for (const url of asked) {
      assert.equal(new URL(url).hostname, ICON_HOST, `${location} is never contacted: ${url}`);
    }
  }
});

test('a title redirect is not followed into a private, loopback or metadata address', async () => {
  for (const location of [...REFUSED_LOCATIONS, 'http://example.com/']) {
    const { asked, implementation } = stubFetch({
      [`https://${ICON_HOST}/`]: redirectTo(location)
    });

    const response = await withFetch(implementation, () =>
      worker.fetch(titleRequest(), harness().env)
    );

    assert.equal(response.status, 204, location);
    assert.equal(await response.text(), '', `${location}: a 204 carries no body`);
    for (const url of asked) {
      assert.equal(new URL(url).hostname, ICON_HOST, `${location} is never contacted: ${url}`);
    }
  }
});

test('a redirect that names a port is not followed on either proxy', async () => {
  for (const location of PORT_LOCATIONS) {
    const icon = stubFetch({
      [`https://${ICON_HOST}/favicon.ico`]: redirectTo(location),
      [`https://${ICON_HOST}/`]: redirectTo(location)
    });

    const iconResponse = await withFetch(icon.implementation, () =>
      worker.fetch(iconRequest(), harness().env)
    );

    assert.equal(iconResponse.status, 204, `${location}: no icon is an answer`);
    for (const url of icon.asked) {
      assert.equal(new URL(url).port, '', `${location} is never contacted: ${url}`);
    }

    const title = stubFetch({ [`https://${ICON_HOST}/`]: redirectTo(location) });

    const titleResponse = await withFetch(title.implementation, () =>
      worker.fetch(titleRequest(), harness().env)
    );

    assert.equal(titleResponse.status, 204, `${location}: no title is an answer`);
    assert.equal(await titleResponse.text(), '', `${location}: a 204 carries no body`);
    assert.deepEqual(title.asked, [`https://${ICON_HOST}/`], `${location} is never contacted`);
  }
});

test('a redirect that names the default port is followed', async () => {
  const followed = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: redirectTo('https://a.example.com:443/favicon.ico'),
    'https://a.example.com/favicon.ico': pngResponse()
  });

  const response = await withFetch(followed.implementation, () =>
    worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.deepEqual(followed.asked, [
    `https://${ICON_HOST}/favicon.ico`,
    'https://a.example.com/favicon.ico'
  ]);
});

test('a page-declared icon at a refused destination is not fetched', async () => {
  for (const href of [
    'https://10.0.0.1/i.png',
    'http://example.com/i.png',
    '//169.254.169.254/i.png',
    'https://example.com:8443/i.png',
    'https://[::1]/i.png'
  ]) {
    const { asked, implementation } = stubFetch({
      [`https://${ICON_HOST}/favicon.ico`]: new Response(null, { status: 404 }),
      [`https://${ICON_HOST}/`]: htmlResponse(
        `<html><head><link rel="icon" href="${href}"></head></html>`
      )
    });

    const response = await withFetch(implementation, () =>
      worker.fetch(iconRequest(), harness().env)
    );

    assert.equal(response.status, 204, href);
    for (const url of asked) {
      assert.equal(new URL(url).hostname, ICON_HOST, `${href} is never contacted: ${url}`);
    }
  }
});

test('three redirects are followed and a fourth stops the chain', async () => {
  const followed = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: redirectTo('https://a.example.com/favicon.ico'),
    'https://a.example.com/favicon.ico': redirectTo('/icons/b.png'),
    'https://a.example.com/icons/b.png': redirectTo('https://b.example.com/favicon.ico'),
    'https://b.example.com/favicon.ico': pngResponse()
  });

  const icon = await withFetch(followed.implementation, () =>
    worker.fetch(iconRequest(), harness().env)
  );
  assert.equal(icon.status, 200, 'three hops are allowed');
  assert.deepEqual(followed.asked, [
    `https://${ICON_HOST}/favicon.ico`,
    'https://a.example.com/favicon.ico',
    'https://a.example.com/icons/b.png',
    'https://b.example.com/favicon.ico'
  ]);

  const stopped = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: redirectTo('https://a.example.com/favicon.ico'),
    [`https://${ICON_HOST}/`]: new Response(null, { status: 404 }),
    'https://a.example.com/favicon.ico': redirectTo('/icons/b.png'),
    'https://a.example.com/icons/b.png': redirectTo('https://b.example.com/favicon.ico'),
    'https://b.example.com/favicon.ico': redirectTo('https://c.example.com/favicon.ico'),
    'https://c.example.com/favicon.ico': pngResponse()
  });

  const cut = await withFetch(stopped.implementation, () =>
    worker.fetch(iconRequest(), harness().env)
  );
  assert.equal(cut.status, 204, 'a fourth redirect is not followed');
  assert.equal(
    stopped.asked.filter((url) => url.endsWith('/favicon.ico')).at(-1),
    'https://b.example.com/favicon.ico'
  );
  assert.ok(!stopped.asked.includes('https://c.example.com/favicon.ico'));
});

test('ordinary public hosts still get their icon and title, unchanged', async () => {
  for (const host of ['example.com', 'itsfoss.com', 'github.com', 'wikipedia.org']) {
    const { asked, implementation } = stubFetch({
      [`https://${host}/favicon.ico`]: pngResponse(),
      [`https://${host}/`]: htmlResponse(
        '<html><head><title>Example &amp; Co</title></head></html>'
      )
    });

    const icon = await withFetch(implementation, () => worker.fetch(iconFor(host), harness().env));
    assert.equal(icon.status, 200, host);
    assert.equal(icon.headers.get('content-type'), 'image/png');
    assert.equal(icon.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(icon.headers.get('cache-control'), /public|max-age/);
    assert.equal(icon.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await icon.arrayBuffer()).byteLength, 4);

    const title = await withFetch(implementation, () =>
      worker.fetch(titleFor(host), harness().env)
    );
    assert.equal(title.status, 200, host);
    assert.deepEqual(await title.json(), { title: 'Example & Co' });
    assert.equal(title.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(title.headers.get('cache-control'), /public|max-age/);

    assert.deepEqual(asked, [`https://${host}/favicon.ico`, `https://${host}/`]);
  }
});

test('an icon or a title fetched for a named host is not stored by the browser', async () => {
  /* The URL carries only a hash of the hostname, so a page the browser keeps is a list of hosts
     for anyone who can read that store. Clearing the app does not reach it, and nothing else in
     the app invalidates it. */
  const { implementation } = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: pngResponse(),
    [`https://${ICON_HOST}/`]: htmlResponse(
      '<html><head><title>Example &amp; Co</title></head></html>'
    )
  });

  const icon = await withFetch(implementation, () => worker.fetch(iconFor(ICON_HOST), harness().env));
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(icon.headers.get('cache-control'), /public|max-age/);

  const title = await withFetch(implementation, () =>
    worker.fetch(titleFor(ICON_HOST), harness().env)
  );
  assert.equal(title.status, 200);
  assert.equal(title.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(title.headers.get('cache-control'), /public|max-age/);
});

test('a redirect to another public host, by name or by address, is still followed', async () => {
  const { asked, implementation } = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: redirectTo('https://www.example.com/favicon.ico'),
    'https://www.example.com/favicon.ico': redirectTo('https://93.184.216.34/favicon.ico'),
    'https://93.184.216.34/favicon.ico': redirectTo('https://[2606:4700:4700::1111]/favicon.ico'),
    'https://[2606:4700:4700::1111]/favicon.ico': pngResponse()
  });

  const icon = await withFetch(implementation, () =>
    worker.fetch(iconRequest(), harness().env)
  );

  assert.equal(icon.status, 200);
  assert.equal(asked.length, 4);
});

test('a title is read after a public redirect', async () => {
  const { asked, implementation } = stubFetch({
    [`https://${ICON_HOST}/`]: redirectTo('https://www.example.com/'),
    'https://www.example.com/': htmlResponse(
      '<html><head><title>Moved Title</title></head></html>'
    )
  });

  const response = await withFetch(implementation, () =>
    worker.fetch(titleRequest(), harness().env)
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: 'Moved Title' });
  assert.deepEqual(asked, [`https://${ICON_HOST}/`, 'https://www.example.com/']);
});

/* ------------------------------------------------- destinations decided by the answer */

const DNS_PUBLIC_HOST = 'dns-public.public-host.com';
const DNS_LOOPBACK_HOST = 'dns-loopback.public-host.com';
const DNS_PRIVATE_HOST = 'dns-rfc1918.public-host.com';
const DNS_METADATA_HOST = 'dns-link-local.public-host.com';

test('a public-looking host that answers with a private address is refused', async () => {
  const dns = {
    [DNS_LOOPBACK_HOST]: { a: ['127.0.0.1'], aaaa: ['::1'] },
    [DNS_PRIVATE_HOST]: { a: ['10.1.2.3'], aaaa: ['fd00::1'] },
    [DNS_METADATA_HOST]: { a: ['169.254.169.254'], aaaa: [] }
  };

  for (const host of [DNS_LOOPBACK_HOST, DNS_PRIVATE_HOST, DNS_METADATA_HOST]) {
    const { asked, implementation } = stubFetch({});

    const icon = await withFetch(
      implementation,
      () => worker.fetch(iconFor(host), harness().env),
      dns
    );
    assert.equal(icon.status, 204, host);
    assert.equal(icon.headers.get('x-proxy-reason'), 'blocked_host', host);

    const title = await withFetch(
      implementation,
      () => worker.fetch(titleFor(host), harness().env),
      dns
    );
    assert.equal(title.status, 204, host);
    assert.equal(title.headers.get('x-proxy-reason'), 'blocked_host', host);

    assert.deepEqual(asked, [], `${host} is never contacted`);
  }
});

test('a host whose answers are all public is fetched exactly as before', async () => {
  const dns = { [DNS_PUBLIC_HOST]: { a: ['93.184.216.34'], aaaa: ['2606:4700:4700::1111'] } };
  const { asked, implementation } = stubFetch({
    [`https://${DNS_PUBLIC_HOST}/favicon.ico`]: pngResponse(),
    [`https://${DNS_PUBLIC_HOST}/`]: htmlResponse(
      '<html><head><title>Resolved &amp; Fine</title></head></html>'
    )
  });

  const icon = await withFetch(
    implementation,
    () => worker.fetch(iconFor(DNS_PUBLIC_HOST), harness().env),
    dns
  );
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.equal(icon.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(icon.headers.get('cache-control'), /public|max-age/);

  const title = await withFetch(
    implementation,
    () => worker.fetch(titleFor(DNS_PUBLIC_HOST), harness().env),
    dns
  );
  assert.equal(title.status, 200);
  assert.deepEqual(await title.json(), { title: 'Resolved & Fine' });

  assert.deepEqual(asked, [
    `https://${DNS_PUBLIC_HOST}/favicon.ico`,
    `https://${DNS_PUBLIC_HOST}/`
  ]);
});

test('a resolution that cannot be read refuses rather than passes', async () => {
  for (const kind of ['http500', 'garbage', 'status', 'noanswer', 'badaddress']) {
    const host = `dns-${kind}.public-host.com`;
    const { asked, implementation } = stubFetch({});

    const response = await withFetch(
      implementation,
      () => worker.fetch(iconFor(host), harness().env),
      { [host]: { kind } }
    );

    assert.equal(response.status, 204, kind);
    assert.equal(response.headers.get('x-proxy-reason'), 'blocked_host', kind);
    assert.deepEqual(asked, [], `${kind} is never contacted`);
  }
});

test('a redirect to a name that resolves private is not followed', async () => {
  const hop = 'dns-private-hop.public-host.com';
  const { asked, implementation } = stubFetch({
    [`https://${ICON_HOST}/favicon.ico`]: redirectTo(`https://${hop}/favicon.ico`),
    /* The chain ends with no icon, so the route tries the page for a declared one. */
    [`https://${ICON_HOST}/`]: new Response(null, { status: 404 })
  });

  const response = await withFetch(
    implementation,
    () => worker.fetch(iconRequest(), harness().env),
    { [hop]: { a: ['192.168.1.9'], aaaa: ['fe80::1'] } }
  );

  assert.equal(response.status, 204, 'the chain ends, as any refused hop does');
  assert.ok(!asked.includes(`https://${hop}/favicon.ico`), `${hop} is never contacted`);
});

test('a verdict is resolved once for a burst of the same host', async () => {
  const host = 'dns-cached.public-host.com';
  const { implementation } = stubFetch({
    [`https://${host}/favicon.ico`]: pngResponse
  });

  dnsQueries.length = 0;
  for (let at = 0; at < 5; at += 1) {
    const response = await withFetch(
      implementation,
      () => worker.fetch(iconFor(host), harness().env),
      {}
    );
    assert.equal(response.status, 200, `request ${at + 1}`);
  }

  const asked = dnsQueries.filter((query) => query.name === host);
  assert.deepEqual(
    asked.map((query) => query.type).sort(),
    ['a', 'aaaa'],
    'one lookup pair for five requests'
  );
});

test('a vault answers its own size without opening anything', async () => {
  const { Vault } = await import('../src/vault.js');
  const map = new Map([
    ['account', { accountId: 'x', authSecret: 'y', plan: 'free', createdAt: 10 }],
    ['vault', { version: 3, updatedAt: 20, ct: 'a'.repeat(64) }],
    ['session:one', { expiresAt: Date.now() + 60_000 }],
    ['session:two', { expiresAt: Date.now() + 60_000 }],
    ['session:gone', { expiresAt: Date.now() - 60_000 }]
  ]);
  const storage = {
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    async delete(key) { return map.delete(key); },
    async list({ prefix }) {
      return [...map.entries()].filter(([key]) => key.startsWith(prefix));
    }
  };

  const vault = new Vault({ storage, id: { name: 'x' } }, {});
  const response = await vault.fetch(new Request('https://vault/admin-stats'));
  const stats = await response.json();

  assert.equal(stats.vaultVersion, 3);
  assert.equal(stats.ctChars, 64, 'the length of the sealed copy, not the copy');
  assert.equal(stats.sessions, 2, 'a session that has expired is not a place');
  assert.equal(JSON.stringify(stats).includes('a'.repeat(64)), false, 'the sealed bytes are counted, not copied');
  assert.equal(JSON.stringify(stats).includes('authSecret'), false, 'and no secret is in the answer');
});

test('a deletion is forwarded to the account, and the operator paths still are not', async () => {
  const { env, calls } = harness({ doStatus: 200, doBody: { ok: true, deletedAt: 1 } });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proof: 'p'.repeat(43) })
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, ACCOUNT);
  assert.equal(calls[0].path, '/delete');
  assert.equal(calls[0].method, 'POST');

  /* The deletion route is not a door to the operator's: a `/delete` that names one is still a
     404 before dispatch. */
  const operator = await worker.fetch(api(`/a/${ACCOUNT}/admin-delete`, { method: 'POST' }), env);
  assert.equal(operator.status, 404, 'the operator path is still a 404 before dispatch');
  assert.equal(calls.length, 1);
});

test('ending one place is forwarded with its id and the caller’s method', async () => {
  const { env, calls } = harness({ doStatus: 200 });
  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/sessions/ABCDEFGHIJK`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${'x'.repeat(43)}` }
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/sessions/ABCDEFGHIJK');
  assert.equal(calls[0].method, 'DELETE');
});

/* The Worker forwards the caller's stream, so an upload over the cap used to be aborted by the
   runtime partway through: the caller saw a network fault for a request that should have been
   refused, and a network fault is what makes it send the whole blob again. */
test('a declared length over the cap is refused before the object is reached', async () => {
  const { env, calls } = harness({ doStatus: 200 });

  const overVault = await worker.fetch(
    api(`/a/${ACCOUNT}/vault`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': String(MAX_VAULT_BODY + 1) },
      body: '{}'
    }),
    env
  );
  assert.equal(overVault.status, 413);
  assert.deepEqual(await overVault.json(), { error: 'too_large' }, 'the shape the object answers with');

  /* A route that reads a small body has a small cap, whatever the account's plan allows. */
  const overSmall = await worker.fetch(
    api(`/a/${ACCOUNT}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(MAX_SMALL_BODY + 1) },
      body: '{}'
    }),
    env
  );
  assert.equal(overSmall.status, 413);
  assert.deepEqual(await overSmall.json(), { error: 'too_large' });

  assert.equal(calls.length, 0, 'neither request reached the object');
});

test('a declared length within the cap is forwarded as it always was', async () => {
  const { env, calls } = harness({ doStatus: 200, doBody: { version: 1 } });
  const body = JSON.stringify({ baseVersion: 0, iv: 'a'.repeat(16), ct: 'abc' });

  const response = await worker.fetch(
    api(`/a/${ACCOUNT}/vault`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
      body
    }),
    env
  );

  assert.equal(response.status, 200, 'the object decided, not the Worker');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/vault');
  assert.equal(calls[0].body, body, 'the object saw the bytes the caller sent');
});

/* The fetch API refuses to construct this request at all — `new Request(url, { method: 'GET',
   body })` throws "Request with GET/HEAD method cannot have body" — while the wire can still
   deliver a body on a read, so a plain object carrying the same fields is the only honest way to
   reach the branch under test. */
test('a GET or HEAD that carries a body is refused as a caller mistake, not answered as a fault', async () => {
  for (const method of ['GET', 'HEAD']) {
    const { env, calls } = harness({ doStatus: 200 });

    const carried = {
      method,
      url: `https://bookmarks.332321.xyz/api/a/${ACCOUNT}/vault`,
      headers: new Headers({ 'content-type': 'application/octet-stream', 'content-length': '1' }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('x'));
          controller.close();
        }
      })
    };

    const { result: response, lines } = await withEvents(() => worker.fetch(carried, env));

    assert.equal(response.status, 400, method);
    assert.deepEqual(await response.json(), { error: 'unexpected_body' }, method);
    assert.equal(calls.length, 0, `${method} never reached the object`);
    assert.equal(
      parsed(lines).some((line) => line.event === 'server_error'),
      false,
      `${method} wrote no internal fault`
    );
  }
});

/* Signing out is a POST, so a URL alone cannot cause it — but a form on any page is a simple
   request the browser will send without asking this server first. The origin the browser states
   is what tells this app's own sign-out apart from one a page elsewhere caused. */
test('a logout from a foreign origin is refused before the object', async () => {
  const { env, calls } = harness({ doStatus: 200 });
  const auth = { authorization: `Bearer ${'x'.repeat(43)}` };

  for (const headers of [
    { ...auth, origin: 'https://elsewhere.example' },
    { ...auth, referer: 'https://elsewhere.example/page' },
    { ...auth, origin: 'null' },
    { ...auth, referer: 'not a url' }
  ]) {
    const response = await worker.fetch(
      api(`/a/${ACCOUNT}/logout`, { method: 'POST', headers }),
      env
    );

    const named = JSON.stringify(headers);
    assert.equal(response.status, 403, named);
    assert.deepEqual(await response.json(), { error: 'forbidden_origin' }, named);
  }

  assert.equal(calls.length, 0, 'no refused request reached the object');

  /* The page's own POST, and one from a client that is not a browser and states no origin. */
  for (const headers of [
    { ...auth, origin: 'https://bookmarks.332321.xyz' },
    { ...auth, referer: 'https://bookmarks.332321.xyz/settings' },
    auth
  ]) {
    const response = await worker.fetch(
      api(`/a/${ACCOUNT}/logout`, { method: 'POST', headers }),
      env
    );
    assert.equal(response.status, 200, JSON.stringify(headers));
  }

  assert.equal(calls.length, 3);
  assert.equal(calls.every((call) => call.path === '/logout'), true);
});

/* The neighbouring path the fetch API can build: a verb that may carry a body, carrying none. The
   forwarded request is read directly rather than through the harness, because the thing being
   checked is that no body and no duplex flag were attached at all. */
test('a POST with no body is forwarded with no body, so nothing says it is sent once', async () => {
  let forwarded = null;
  const env = {
    VAULTS: {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async (request) => {
          forwarded = request;
          return new Response(JSON.stringify({ nonce: 'abc' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      })
    }
  };

  const response = await worker.fetch(api(`/a/${ACCOUNT}/challenge`, { method: 'POST' }), env);

  assert.equal(response.status, 200, 'the object answered, so the request was constructible');
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.body, null, 'no body and no duplex flag were attached');
  assert.equal(forwarded.headers.get('x-vault-source')?.length, 64, 'the source still travels');
});

test('the guide keeps its own files, but not with the app shell rules', async () => {
  const env = {
    ASSETS: {
      fetch: async (request) =>
        new Response('x', {
          headers: {
            'content-type': request.url.endsWith('.png') ? 'image/png' : 'text/css',
            etag: '"v1"'
          }
        })
    }
  };
  const at = async (path) => (await worker.fetch(new Request(`https://bookmarks.332321.xyz${path}`), env)).headers.get('cache-control');

  /* A guide is read from a search result, often twice; its screenshot should come from the browser the second time. */
  assert.equal(await at('/docs/img/collected.png'), 'public, max-age=86400');
  assert.equal(await at('/docs/docs.css'), 'public, max-age=3600');
  assert.equal(await at('/docs/docs.js'), 'public, max-age=3600');
  /* The app shell is different: the worker's cache name is what versions it, so the browser must ask. */
  assert.equal(await at('/app.js'), 'public, max-age=0, must-revalidate');
  assert.equal(await at('/bookmarks.css'), 'public, max-age=0, must-revalidate');
  assert.equal(await at('/docs/start'), 'public, max-age=300');
});
