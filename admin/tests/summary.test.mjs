/**
 * The aggregation, with fake Durable Object stubs: no network and no real account id.
 *
 * The Registry answers a fixed id list and each Vault answers fixed counters. What is asserted
 * is the shape of the summary, that a failing object is visible rather than dropped, and that
 * no full id reaches the JSON or the page.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import {
  SESSION_COOKIE,
  collectSummary,
  csrfToken,
  renderPage,
  signSession
} from '../src/page.js';

const FIRST = 'A'.repeat(22);
const SECOND = 'B'.repeat(22);
const MAX = 50;

const SESSION_SECRET = 'test-session-secret-0123456789abc';
const AUTH = {
  GITHUB_CLIENT_ID: 'test-client-id',
  GITHUB_CLIENT_SECRET: 'test-client-secret',
  SESSION_SECRET,
  ALLOWED_LOGIN: 'Aravinth-Earth',
  VAULT_ADMIN_SECRET: 'test-vault-admin-secret'
};

const STATS = {
  plan: 'free',
  units: 0,
  createdAt: 1_700_000_000_000,
  lastSeenAt: 1_700_100_000_000,
  trialEndsAt: 1_702_592_000_000,
  paidUntil: null,
  vaultVersion: 4,
  ctChars: 42_000,
  updatedAt: 1_700_100_000_000,
  capChars: 160_000,
  readOnly: false,
  sessions: 2
};

function fakeEnv({
  ids = [FIRST, SECOND],
  stats = () => STATS,
  registryStatus = 200,
  vaultFailure = new Map()
} = {}) {
  const asked = [];
  const vaultCalls = [];
  const audit = [];

  return {
    asked,
    vaultCalls,
    audit,
    env: {
      ...AUTH,
      REGISTRY: {
        idFromName: (name) => ({ name }),
        get: () => ({
          fetch: async (request) => {
            const path = new URL(request.url).pathname;
            asked.push(path);
            if (path === '/invites/new') {
              return Response.json({ codes: ['code-one', 'code-two'], roomLeft: 3 });
            }
            if (path === '/audit') {
              if (request.method === 'POST') {
                audit.push(JSON.parse(await request.text()));
                return Response.json({ ok: true });
              }
              return Response.json({ entries: audit.slice().reverse() });
            }
            if (registryStatus !== 200) {
              return new Response(JSON.stringify({ error: 'boom' }), { status: registryStatus });
            }
            return Response.json({ ids, count: ids.length, max: MAX });
          }
        })
      },
      VAULTS: {
        idFromName: (name) => ({ name }),
        get: ({ name }) => ({
          fetch: async (request) => {
            const url = new URL(request.url);
            asked.push(`${url.pathname}:${name}`);
            vaultCalls.push({
              path: url.pathname,
              secret: request.headers.get('x-admin-secret')
            });
            if (vaultFailure.has(name)) {
              return new Response(JSON.stringify({ error: 'no_account' }), {
                status: vaultFailure.get(name)
              });
            }
            return Response.json(stats(name));
          }
        })
      }
    }
  };
}

async function signed(env, path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('cookie', `${SESSION_COOKIE}=${await signSession(Date.now(), SESSION_SECRET)}`);
  return worker.fetch(new Request(`https://admin.332321.xyz${path}`, { ...init, headers }), env);
}

test('both account-id shapes are live rows: the phrase id and the committed one', async () => {
  /* Every account made with a signing key is named by 64 lowercase hex, and the page used to accept only the 22-character
     phrase id: the operator saw "this id is not an account id" for every new account, with no counters and no actions,
     and the actions themselves refused the same ids. */
  const committed = '0123456789abcdef'.repeat(4);
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST, committed] });

  const summary = await collectSummary(env);

  assert.equal(summary.reachable, 2, 'both rows are read');
  for (const row of summary.accounts) {
    assert.equal(row.available, true);
    assert.equal(row.unusable, undefined);
    assert.match(row.fingerprint, /^[0-9a-f]{6}$/);
  }
  assert.deepEqual(vaultCalls.map((call) => call.path), ['/admin-stats', '/admin-stats']);
});

test('an id that is not a string in either account-id shape is an unavailable row, never a live one', async () => {
  /* JSON can carry an object, a number, null and an array, and `TextEncoder` coerces each of
     them into text, so a digest of one used to pass for an account's fingerprint. */
  const malformed = [{ id: FIRST }, 42, null, [FIRST]];
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST, ...malformed] });

  const summary = await collectSummary(env);

  assert.equal(summary.count, 5);
  assert.equal(summary.accounts.length, 5, 'every listed id keeps a row');
  assert.equal(summary.reachable, 1);
  assert.equal(summary.totals.ctChars, STATS.ctChars, 'only the readable row is summed');

  const [valid, ...unusable] = summary.accounts;
  assert.equal(valid.available, true, 'the valid id is still measured');
  assert.match(valid.fingerprint, /^[0-9a-f]{6}$/);
  assert.equal(valid.ctChars, STATS.ctChars);

  assert.equal(unusable.length, malformed.length);
  for (const row of unusable) {
    assert.equal(row.available, false, 'an unusable id is never a live row');
    assert.equal(row.fingerprint, null, 'nothing names it as if it were an account');
    assert.equal(row.unusable, true);
    assert.equal(row.ctChars, undefined, 'nothing is measured for it');
  }

  assert.deepEqual(
    vaultCalls.map((call) => call.path),
    ['/admin-stats'],
    'only the valid id is asked for its counters'
  );

  const text = JSON.stringify(summary);
  assert.ok(!text.includes(FIRST), 'no full account id is in the summary');
  assert.ok(!text.includes('[object Object]'), 'no coerced value passes as a fingerprint');

  const html = renderPage(summary);
  assert.match(html, /This id is not an account id/);
  assert.match(html, /<code>—<\/code>/, 'an unusable row is named by a dash, not a digest');
});

test('the summary carries the counters of every account and no id', async () => {
  const { env } = fakeEnv();
  const summary = await collectSummary(env, 1_700_200_000_000);

  assert.equal(summary.generatedAt, 1_700_200_000_000);
  assert.equal(summary.count, 2);
  assert.equal(summary.max, MAX);
  assert.equal(summary.reachable, 2);
  assert.equal(summary.accounts.length, 2);

  assert.deepEqual(summary.totals, {
    ctChars: 84_000,
    /* What the objects really hold: one copy each, so the live figure and the allocated figure agree. The size column
       reads this one, because the quota is compared against what is allocated. */
    storedChars: 84_000,
    capChars: 320_000,
    sessions: 4,
    activePlaces: 0,
    rows: 0,
    rowBytes: 0,
    reads: 0,
    writes: 0,
    conflicts: 0,
    throttles: 0,
    v2: 0,
    v1: 2,
    disabled: 0
  });

  for (const row of summary.accounts) {
    assert.match(row.fingerprint, /^[0-9a-f]{6}$/);
    assert.equal(row.available, true);
    assert.equal(row.ctChars, 42_000);
    assert.equal(row.capChars, 160_000);
    assert.equal(row.usedPercent, 26);
    assert.equal(row.vaultVersion, 4);
    assert.equal(row.sessions, 2);
    assert.equal(row.disabled, null);
    assert.equal(row.firstSetupAt, STATS.createdAt);
    assert.equal(row.lastSignInAt, STATS.lastSeenAt);
  }

  assert.notEqual(summary.accounts[0].fingerprint, summary.accounts[1].fingerprint);

  const text = JSON.stringify(summary);
  for (const id of [FIRST, SECOND]) {
    assert.ok(!text.includes(id), 'no full account id is in the summary');
  }
});

test('the setup and sign-in times fall back to the vault save stamp', async () => {
  const { env } = fakeEnv({
    ids: [FIRST],
    stats: () => ({ ...STATS, createdAt: null, lastSeenAt: null })
  });
  const summary = await collectSummary(env);

  assert.equal(summary.accounts[0].firstSetupAt, STATS.updatedAt);
  assert.equal(summary.accounts[0].lastSignInAt, STATS.updatedAt);
});

test('an unreachable object keeps its row and is marked unavailable', async () => {
  const { env } = fakeEnv({ vaultFailure: new Map([[SECOND, 404]]) });
  const summary = await collectSummary(env);

  assert.equal(summary.count, 2);
  assert.equal(summary.reachable, 1);
  assert.equal(summary.accounts[1].available, false);
  assert.equal(summary.accounts[1].status, 404);
  assert.equal(summary.totals.ctChars, STATS.ctChars, 'only the readable row is summed');
});

test('the summary reads rows, places, traffic and the free-tier lower bound', async () => {
  const stats = {
    ...STATS,
    protocol: 'v2',
    blob: true,
    blobRetiredAt: 1_700_150_000_000,
    rows: { count: 10, bytes: 2_000, head: 12 },
    places: { total: 2, active: 1, signedIn: 1, v1: 0, v2: 2 },
    traffic: { day: '2023-11-16', reads: 70_000, writes: 0, conflicts: 2, throttles: 3 }
  };
  const { env } = fakeEnv({ ids: [FIRST], stats: () => stats });
  const summary = await collectSummary(env, 1_700_200_000_000);
  const row = summary.accounts[0];

  assert.equal(row.protocol, 'v2');
  assert.equal(row.blob, true);
  assert.equal(row.blobRetiredAt, 1_700_150_000_000);
  assert.deepEqual(row.rows, { count: 10, bytes: 2_000, head: 12 });
  assert.deepEqual(row.places, { total: 2, active: 1, signedIn: 1, v1: 0, v2: 2 });
  assert.deepEqual(row.traffic, { day: '2023-11-16', reads: 70_000, writes: 0, conflicts: 2, throttles: 3 });
  assert.equal(summary.totals.v2, 1);
  assert.equal(summary.totals.rows, 10);
  assert.equal(summary.today.requests, 70_000);
  assert.equal(summary.today.usedPercent, 70);
  assert.deepEqual(summary.today.alerts, [70]);
});

test('every account field is classified metadata, and the nested counters are closed', async () => {
  const stats = {
    ...STATS,
    protocol: 'v2',
    blob: true,
    blobRetiredAt: 1_700_150_000_000,
    rows: { count: 10, bytes: 2_000, head: 12 },
    places: { total: 2, active: 1, signedIn: 1, v1: 0, v2: 2 },
    traffic: { day: '2023-11-16', reads: 4, writes: 3, conflicts: 0, throttles: 1 }
  };
  const { env } = fakeEnv({ ids: [FIRST], stats: () => stats });
  const summary = await collectSummary(env, 1_700_200_000_000);
  const row = summary.accounts[0];

  /* A new field added to a row without being named here fails the build. The list is the
     operator page's whole vocabulary; none of it can be a bookmark, a URL, a name or a key. */
  assert.deepEqual(Object.keys(row).sort(), [
    'available',
    'blob',
    'blobRetiredAt',
    'capChars',
    'ctChars',
    'disabled',
    'fingerprint',
    'firstSetupAt',
    'lastSignInAt',
    'paidUntil',
    'pausedAt',
    'places',
    'protocol',
    'rows',
    'sessions',
    'storedChars',
    'traffic',
    'units',
    'updatedAt',
    'usedPercent',
    'vaultVersion',
    'via'
  ]);
  assert.deepEqual(Object.keys(row.rows).sort(), ['bytes', 'count', 'head']);
  assert.deepEqual(Object.keys(row.places).sort(), ['active', 'signedIn', 'total', 'v1', 'v2']);
  assert.deepEqual(Object.keys(row.traffic).sort(), ['conflicts', 'day', 'reads', 'throttles', 'writes']);

  const keys = new Set();
  (function walk(value) {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, entry] of Object.entries(value)) {
      keys.add(key);
      walk(entry);
    }
  })(summary);
  for (const forbidden of ['authSecret', 'proofKey', 'sessionToken', 'ct', 'iv', 'bookmarks', 'url']) {
    assert.equal(keys.has(forbidden), false, `${forbidden} is not a field in the summary`);
  }
});

test('a partial or stale stats answer cannot turn a total into NaN', async () => {
  const broken = {
    ...STATS,
    rows: { count: 'many', bytes: -4 },
    places: { total: null, active: 'x', signedIn: undefined, v1: 1.5, v2: NaN },
    traffic: { reads: 1.5, writes: null, conflicts: 'x', throttles: -2 },
    blobRetiredAt: 'soon'
  };
  const { env } = fakeEnv({ ids: [FIRST], stats: () => broken });
  const summary = await collectSummary(env);
  const row = summary.accounts[0];

  assert.deepEqual(row.rows, { count: 0, bytes: 0, head: 0 });
  assert.deepEqual(row.places, { total: 2, active: 0, signedIn: 2, v1: 0, v2: 0 });
  assert.deepEqual(row.traffic, { day: '', reads: 0, writes: 0, conflicts: 0, throttles: 0 });
  assert.equal(row.blobRetiredAt, null);

  for (const value of [
    summary.totals.rows,
    summary.totals.rowBytes,
    summary.totals.reads,
    summary.totals.writes,
    summary.today.requests,
    summary.today.usedPercent
  ]) {
    assert.ok(Number.isFinite(value), 'a total is a number, never NaN');
  }
});

test('a stats answer with an unmapped field is not copied into the summary', async () => {
  const { env } = fakeEnv({
    ids: [FIRST],
    stats: () => ({ ...STATS, protocol: 'v2', secretNote: 'do not copy', ct: 'sealed bytes' })
  });
  const summary = await collectSummary(env, 1_700_200_000_000);
  const text = JSON.stringify(summary);

  assert.equal(text.includes('do not copy'), false);
  assert.equal(text.includes('sealed bytes'), false);
  assert.equal(summary.accounts[0].secretNote, undefined);
});

test('the summary asks each object once', async () => {
  const { env, asked } = fakeEnv({ ids: [FIRST] });
  await collectSummary(env);

  /* The accounts once each, and the Registry once more for the codes, the cap and the operator log. */
  assert.deepEqual(
    asked.filter((entry) => !entry.startsWith('/admin-stats:')).sort(),
    ['/admin-list', '/invites', '/settings', '/audit'].sort()
  );
  assert.deepEqual(
    asked.filter((entry) => entry.startsWith('/admin-stats:')),
    [`/admin-stats:${FIRST}`],
    'each vault object is asked once'
  );
});

test('a registry that refuses is a 502 rather than an empty page', async () => {
  const { env } = fakeEnv({ registryStatus: 500 });
  await assert.rejects(() => collectSummary(env), /registry answered 500/);

  const response = await signed(env, '/api/summary');
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'upstream_unavailable' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('GET /api/summary answers JSON with no-store and noindex', async () => {
  const { env } = fakeEnv();
  const response = await signed(env, '/api/summary');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  assert.match(response.headers.get('content-type'), /application\/json/);

  const body = await response.json();
  assert.equal(body.count, 2);
  assert.equal(body.accounts.length, 2);
  assert.ok(!JSON.stringify(body).includes(FIRST));
});

test('the page renders the same numbers and no id or script', async () => {
  const { env } = fakeEnv();
  const response = await signed(env, '/');
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);

  const summary = await collectSummary(env);
  for (const row of summary.accounts) {
    assert.ok(html.includes(row.fingerprint), 'each row is named by its fingerprint');
  }
  /* The authenticated page carries the full id only in a hidden action field; the JSON API does not. */
  assert.ok(html.includes(`name="id" value="${FIRST}"`), 'the page can act on the row');
  assert.equal(summary.accounts[0].id, undefined, 'the API summary has no full id');
  /* The card names what is allocated, which is what the quota is compared against; the live figure sits in each row. */
  assert.match(html, /84,000 allocated \/ 320,000/);
  assert.match(html, /<strong>26%<\/strong><span class="size-ratio"> · 42,000 \/ 160,000/, 'the percentage is the quota\'s own arithmetic');
  assert.match(html, /42,000 allocated/, 'and the disk figure is stated beside it');
  assert.doesNotMatch(html, /<script/i);
});

test('usage aggregates are optional and never take the account summary with them', async () => {
  const { env } = fakeEnv();
  const without = await collectSummary(env);
  assert.equal(without.usage.configured, false);

  const usageAsked = [];
  env.USAGE = {
    idFromName: (name) => ({ name }),
    get: () => ({
      fetch: async (request) => {
        usageAsked.push(new URL(request.url).search);
        return Response.json({ configured: true, totals: { vaults: 2 } });
      }
    })
  };
  const withUsage = await collectSummary(env);
  assert.equal(withUsage.usage.configured, true);
  assert.equal(withUsage.usage.totals.vaults, 2);
  assert.equal(withUsage.accounts.length, 2);
  assert.deepEqual(usageAsked, ['?days=30'], 'the Usage object is asked for the default period');

  await collectSummary(env, Date.now(), { page: 'usage', usageDays: 7 });
  assert.deepEqual(usageAsked, ['?days=30', '?days=7'], 'the chosen period reaches the Usage object');
});

test('the usage page passes its chosen period to the Usage object', async () => {
  const { env } = fakeEnv();
  const asked = [];
  env.USAGE = {
    idFromName: (name) => ({ name }),
    get: () => ({
      fetch: async (request) => {
        asked.push(new URL(request.url).search);
        return Response.json({
          configured: true,
          range: 7,
          totals: { vaults: 2, active1: 1, active7: 2, active30: 2, new7: 1, new30: 2, exactVaults: 0, exactBookmarks: 0 },
          sync: { on: 1, off: 1 },
          formats: [], apps: [], platforms: [], tiers: [], buckets: [], exactBuckets: [], countries: [], daily: []
        });
      }
    })
  };

  const response = await signed(env, '/usage?days=7');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<a href="\/usage\?days=7" aria-current="page">7d<\/a>/);
  assert.deepEqual(asked, ['?days=7']);
});

test('the usage CSV is a long table and never starts a cell with a formula', async () => {
  const { env } = fakeEnv();
  env.USAGE = {
    idFromName: (name) => ({ name }),
    get: () => ({
      fetch: async () => Response.json({
        configured: true,
        range: 7,
        totals: { vaults: 2, active1: 1, active7: 2, exactVaults: 1, exactBookmarks: 12 },
        sync: { on: 1, off: 1 },
        formats: [{ format: 'argon2id-v1', vaults: 2 }],
        apps: [{ app: '=cmd', vaults: 1 }],
        platforms: [], tiers: [], buckets: [], exactBuckets: [],
        countries: [{ country: 'AU', opens: 3 }],
        daily: [{ day: '2026-12-01', created: 1, opened: 2, deleted: 0 }]
      })
    })
  };

  const response = await signed(env, '/usage.csv?days=7');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/csv/);
  assert.match(response.headers.get('content-disposition'), /bookmarks-usage-7d-/);

  const text = await response.text();
  assert.match(text, /^section,name,detail,value\r\n/);
  assert.match(text, /\r\nsummary,period_days,,7\r\n/);
  assert.match(text, /\r\nsummary,reporting_vaults,,2\r\n/);
  assert.match(text, /\r\ndaily,2026-12-01,opened,2\r\n/);
  assert.match(text, /\r\ncountry,AU,opens,3\r\n/);
  assert.match(text, /\r\napp,'=cmd,vaults,1\r\n/, 'a formula-looking app version is text');
});

test('the three operator pages read only what they show', async () => {
  const usage = fakeEnv();
  const usagePage = await signed(usage.env, '/usage');
  assert.equal(usagePage.status, 200);
  assert.match(await usagePage.text(), /<a href="\/usage" aria-current="page">Usage<\/a>/);
  assert.equal(usage.asked.some((path) => path.includes('/admin-stats')), false,
    'the usage page does not read every vault');

  const invites = fakeEnv();
  const invitesPage = await signed(invites.env, '/invites');
  assert.equal(invitesPage.status, 200);
  assert.match(await invitesPage.text(), /<h2>Invite codes<\/h2>/);
  assert.equal(invites.asked.some((path) => path.includes('/admin-stats')), false,
    'the invites page does not read every vault');

  const accounts = fakeEnv();
  await signed(accounts.env, '/accounts');
  assert.equal(accounts.asked.some((path) => path.includes('/admin-stats')), true,
    'the accounts page does read the counters');
});

test('an account id opens a detail page, and an unknown id says so', async () => {
  const { env } = fakeEnv();
  const detail = await signed(env, `/accounts/${FIRST}`);
  assert.equal(detail.status, 200);
  const html = await detail.text();
  assert.match(html, /<section id="account-detail"/);
  assert.match(html, /<code class="account-id">A{22}<\/code>/);
  assert.match(html, /← Back to accounts/);

  const missing = await signed(env, '/accounts/does-not-exist');
  assert.equal(missing.status, 200);
  assert.match(await missing.text(), /Account not found/);
});

test('an unknown path is a 404 and a write is a 405', async () => {
  const { env } = fakeEnv();

  const missing = await signed(env, '/nothing');
  assert.equal(missing.status, 404);

  const write = await signed(env, '/api/summary', { method: 'POST' });
  assert.equal(write.status, 405);
});

test('the page says when an object could not be read', () => {
  const html = renderPage({
    generatedAt: 1_700_200_000_000,
    count: 1,
    max: MAX,
    reachable: 0,
    totals: { ctChars: 0, capChars: 0, sessions: 0 },
    accounts: [{ fingerprint: 'abcdef', available: false, status: 503 }]
  });

  assert.match(html, /<tr class="is-unavailable">/);
  assert.match(html, /This account's object refused the read \(HTTP 503\)/);
  assert.match(html, /left out of the totals/);
  assert.match(html, /1 of 1 account objects could not be read/);
});

test('a page that cannot be read is an HTML 502 with a way back, not a bare sentence', async () => {
  const { env } = fakeEnv({ registryStatus: 500 });
  const response = await signed(env, '/');

  assert.equal(response.status, 502);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const html = await response.text();
  assert.match(html, /<h1>The accounts could not be read<\/h1>/);
  assert.match(html, /role="alert"/);
  assert.match(html, /<a href="\/accounts">Back to the accounts<\/a>/);
  assert.doesNotMatch(html, /<script/i);
});

test('the served page is safe at 390px: it names its tables and scrolls them, not itself', async () => {
  const { env } = fakeEnv();
  const html = await (await signed(env, '/')).text();

  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
  assert.match(html, /<div class="scroll-region" role="region" aria-label="Accounts table"/);
  assert.match(html, /<p class="table-note">2 shown of 2 accounts · 2 of 50 slots used<\/p>/);

  const tables = (html.match(/<table\b/g) ?? []).length;
  assert.equal(tables, 1, 'the accounts table is drawn even when no codes exist');
  assert.equal((html.match(/<div class="scroll-region"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /100vw/);
});

async function postAs(env, path, fields, { csrf } = {}) {
  const session = await signSession(Date.now(), SESSION_SECRET);
  const token = csrf === undefined ? await csrfToken(session, SESSION_SECRET) : csrf;
  const headers = new Headers({
    cookie: `${SESSION_COOKIE}=${session}`,
    'content-type': 'application/x-www-form-urlencoded'
  });
  return worker.fetch(
    new Request(`https://admin.332321.xyz${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ csrf: token, ...fields })
    }),
    env
  );
}

test('a disable post carries the session token and the shared secret', async () => {
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST] });
  const response = await postAs(env, '/accounts/disable', {
    id: FIRST,
    fp: 'abcdef',
    reason: 'spam'
  });

  assert.equal(response.status, 302);
  assert.match(response.headers.get('location'), /notice=disabled/);
  assert.deepEqual(vaultCalls.at(-1), {
    path: '/admin-disable',
    secret: 'test-vault-admin-secret'
  });
});

test('a post without the token is refused before the Vault is touched', async () => {
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST] });
  const response = await postAs(env, '/accounts/disable', { id: FIRST, fp: 'abcdef' }, { csrf: 'wrong' });

  assert.equal(response.status, 403);
  assert.equal(vaultCalls.length, 0);
});

test('each successful operator action writes one audit line', async () => {
  const { env, audit } = fakeEnv({ ids: [FIRST] });

  await postAs(env, '/accounts/disable', { id: FIRST, fp: 'abcdef', reason: 'spam' });
  assert.deepEqual(audit.at(-1), {
    action: 'disable_account', by: 'Aravinth-Earth', target: 'abcdef', detail: 'spam'
  });

  await postAs(env, '/accounts/enable', { id: FIRST, fp: 'abcdef' });
  assert.equal(audit.at(-1).action, 'enable_account');

  await postAs(env, '/accounts/end', { id: FIRST, fp: 'abcdef', confirm: 'DELETE' });
  assert.equal(audit.at(-1).action, 'end_account');

  await postAs(env, '/invites', { count: '2', days: '7' });
  assert.deepEqual(audit.at(-1), {
    action: 'mint_invites', by: 'Aravinth-Earth', target: 'invites', detail: '2 of 2 for 7 day(s)'
  });

  await postAs(env, '/invites/revoke', { id: 'a1b2c3d4' });
  assert.equal(audit.at(-1).action, 'revoke_invite');

  await postAs(env, '/cap', { maxAccounts: '25' });
  assert.equal(audit.at(-1).action, 'set_cap');
  assert.equal(audit.at(-1).detail, 'accounts 25');
});

test('the accounts page shows recent actions, and other pages do not read the log', async () => {
  const { env, audit } = fakeEnv({ ids: [FIRST] });
  audit.push({
    at: 1_700_000_000_000,
    action: 'disable_account',
    by: 'Aravinth-Earth',
    target: 'abcdef',
    detail: 'spam'
  });

  const response = await signed(env, '/accounts');
  const html = await response.text();
  assert.match(html, /<section id="audit"/);
  assert.match(html, /Recent operator actions/);
  assert.match(html, /Disabled an account/);
  assert.match(html, /spam/);

  const usage = fakeEnv();
  await signed(usage.env, '/usage');
  assert.equal(usage.asked.includes('/audit'), false, 'the usage page does not read the operator log');
});

test('the access settings and the account detail can set cloud limits', async () => {
  const { env, vaultCalls, audit } = fakeEnv({ ids: [FIRST] });

  const detail = await signed(env, `/accounts/${FIRST}`);
  const html = await detail.text();
  assert.match(html, /action="\/accounts\/cap"/);
  assert.match(html, /name="capChars"/);

  const changed = await postAs(env, '/accounts/cap', { id: FIRST, fp: 'abcdef', capChars: '500000' });
  assert.equal(changed.status, 302);
  assert.match(changed.headers.get('location'), new RegExp(`/accounts/${FIRST}\\?notice=cap_changed`));
  assert.deepEqual(vaultCalls.at(-1), {
    path: '/admin-cap',
    secret: 'test-vault-admin-secret'
  });
  assert.equal(audit.at(-1).action, 'set_account_cap');
  assert.equal(audit.at(-1).detail, '500000');

  const invites = await signed(env, '/invites');
  assert.match(await invites.text(), /name="defaultCapChars"/);
  const saved = await postAs(env, '/cap', { maxAccounts: '25', defaultCapChars: '250000' });
  assert.equal(saved.status, 302);
  assert.equal(saved.headers.get('location'), '/invites?notice=cap_changed');
  assert.equal(audit.at(-1).detail, 'accounts 25, new account limit 250000');
});

test('making a code returns to the page with the code in a one-time cookie', async () => {
  const { env } = fakeEnv();
  const response = await postAs(env, '/invites', { count: '2', days: '7', state: 'active', q: 'abc', codes: 'live' });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/invites?minted=1&state=active&q=abc&codes=live');
  const cookie = response.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^__Host-admin-minted=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Max-Age=120/);
});

test('ending an account needs the typed confirmation and calls the delete route', async () => {
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST] });

  const refused = await postAs(env, '/accounts/end', { id: FIRST, fp: 'abcdef', confirm: 'no' });
  assert.equal(refused.status, 302);
  assert.match(refused.headers.get('location'), /notice=confirm_delete/);
  assert.equal(vaultCalls.length, 0);

  const ended = await postAs(env, '/accounts/end', { id: FIRST, fp: 'abcdef', confirm: 'DELETE' });
  assert.equal(ended.status, 302);
  assert.match(ended.headers.get('location'), /notice=ended/);
  assert.equal(vaultCalls.at(-1).path, '/admin-delete');
});

test('enable is its own action, and an unconfigured secret refuses the write', async () => {
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST] });
  const enabled = await postAs(env, '/accounts/enable', { id: FIRST, fp: 'abcdef' });
  assert.equal(enabled.status, 302);
  assert.equal(vaultCalls.at(-1).path, '/admin-enable');

  const unconfigured = fakeEnv({ ids: [FIRST] });
  delete unconfigured.env.VAULT_ADMIN_SECRET;
  const refused = await postAs(unconfigured.env, '/accounts/disable', { id: FIRST, fp: 'abcdef' });
  assert.equal(refused.status, 503);
  assert.equal(unconfigured.vaultCalls.length, 0);
});

test('a refused action is an HTML page under the same policy, with the reason in an alert', async () => {
  const { env, vaultCalls } = fakeEnv({ ids: [FIRST] });
  const response = await postAs(env, '/accounts/disable', { id: FIRST, fp: 'abcdef' }, { csrf: 'wrong' });

  assert.equal(response.status, 403);
  assert.equal(vaultCalls.length, 0);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);

  const html = await response.text();
  assert.match(html, /<h1>That form expired<\/h1>/);
  assert.match(html, /<p role="alert">Reload the operator page and try again\.<\/p>/);
  assert.doesNotMatch(html, /<script/i);
});

test('a fingerprint is keyed by the session secret, so it cannot be computed without it', async () => {
  const { env } = fakeEnv({ ids: [FIRST] });
  const named = await collectSummary(env);

  const other = { ...env, SESSION_SECRET: 'an-entirely-different-session-secret-00' };
  const renamed = await collectSummary(other);

  assert.equal(named.accounts[0].fingerprint.length, renamed.accounts[0].fingerprint.length, 'the column keeps its shape');
  assert.notEqual(
    named.accounts[0].fingerprint,
    renamed.accounts[0].fingerprint,
    'the same id under another secret is another name'
  );
  assert.match(named.accounts[0].fingerprint, /^[0-9a-f]{6}$/);
});
