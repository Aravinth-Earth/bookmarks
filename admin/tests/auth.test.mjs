/**
 * The sign-in gate, with a stubbed GitHub: no network and no real credentials.
 *
 * The point of these tests is refusal. Every route is closed while a secret is missing, a
 * session cookie that is absent, expired or tampered opens nothing, the callback refuses a
 * state that does not match its cookie, and only the configured login is accepted. The single
 * success path is driven through fake token and user answers, and its cookie is checked with
 * the same HMAC the Worker verifies.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import {
  SESSION_COOKIE,
  STATE_COOKIE,
  signSession,
  verifySession
} from '../src/page.js';

const BASE = 'https://admin.332321.xyz';
const SESSION_SECRET = 'test-session-secret-0123456789abc';
const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret';
const ALLOWED_LOGIN = 'Aravinth-Earth';

function authorized(overrides = {}) {
  return {
    GITHUB_CLIENT_ID: CLIENT_ID,
    GITHUB_CLIENT_SECRET: CLIENT_SECRET,
    SESSION_SECRET,
    ALLOWED_LOGIN,
    ...overrides
  };
}

/** Configured secrets plus empty Durable Objects, so an opened view answers 200. */
function stubbed(overrides = {}) {
  return {
    ...authorized(overrides),
    REGISTRY: {
      idFromName: (name) => ({ name }),
      get: () => ({ fetch: async () => Response.json({ ids: [], count: 0, max: 50 }) })
    },
    VAULTS: {
      idFromName: (name) => ({ name }),
      get: () => ({ fetch: async () => Response.json({}) })
    }
  };
}

async function session(issuedAt = Date.now()) {
  return `${SESSION_COOKIE}=${await signSession(issuedAt, SESSION_SECRET)}`;
}

function request(env, path, init = {}) {
  return worker.fetch(new Request(`${BASE}${path}`, init), env);
}

function stubGitHub({ token = 'gho_test', login = 'aravinth-earth', id = 55803552, tokenError = null } = {}) {
  const original = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });

    if (url === 'https://github.com/login/oauth/access_token') {
      if (tokenError) throw tokenError;
      return Response.json({ access_token: token });
    }
    if (url === 'https://api.github.com/user') {
      return Response.json({ login, id });
    }
    throw new Error(`unexpected request to ${url}`);
  };

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

test('a missing or empty secret refuses every route', async () => {
  const paths = [
    '/',
    '/api/summary',
    '/auth',
    '/auth/callback?code=x&state=y',
    '/auth/logout',
    '/nothing'
  ];
  const broken = [
    { GITHUB_CLIENT_ID: undefined },
    { GITHUB_CLIENT_SECRET: '' },
    { SESSION_SECRET: '   ' }
  ];

  for (const overrides of broken) {
    /* No Durable Object bindings at all: a 503 rather than a thrown error proves neither
       object was asked for anything. */
    const env = authorized(overrides);

    for (const path of paths) {
      const response = await request(env, path);
      assert.equal(response.status, 503, `${path} is closed`);
      assert.match(await response.text(), /refuses every request/);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  }
});

test('a session secret shorter than 32 bytes refuses every route', async () => {
  const env = authorized({ SESSION_SECRET: 'short-secret' });

  for (const path of ['/', '/api/summary', '/auth']) {
    const response = await request(env, path);
    assert.equal(response.status, 503, `${path} is closed`);

    const body = await response.text();
    assert.match(body, /SESSION_SECRET/);
    assert.match(body, /at least 32 bytes/);

    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

test('a signed session opens the view, an expired or tampered one does not', async () => {
  const env = stubbed();

  const open = await request(env, '/api/summary', { headers: { cookie: await session() } });
  assert.equal(open.status, 200);
  assert.equal((await open.json()).count, 0);

  const expired = await session(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const refused = await request(env, '/api/summary', { headers: { cookie: expired } });
  assert.equal(refused.status, 401);
  assert.deepEqual(await refused.json(), { error: 'unauthorized' });

  const [name, value] = (await session()).split('=');
  const tampered = `${name}=${value.slice(0, -1)}${value.endsWith('0') ? '1' : '0'}`;
  const redirected = await request(env, '/', { headers: { cookie: tampered } });
  assert.equal(redirected.status, 302);
  assert.equal(redirected.headers.get('location'), '/auth');
});

test('without a cookie the page redirects and the API answers 401', async () => {
  const env = stubbed();

  const page = await request(env, '/');
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/auth');

  const api = await request(env, '/api/summary');
  assert.equal(api.status, 401);
  assert.deepEqual(await api.json(), { error: 'unauthorized' });
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('GET /auth sends the browser to GitHub with a state cookie', async () => {
  const response = await request(authorized(), '/auth');
  assert.equal(response.status, 302);

  const target = new URL(response.headers.get('location'));
  assert.equal(`${target.origin}${target.pathname}`, 'https://github.com/login/oauth/authorize');
  assert.equal(target.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(target.searchParams.get('redirect_uri'), `${BASE}/auth/callback`);
  assert.equal(target.searchParams.get('scope'), '');

  const state = target.searchParams.get('state');
  assert.match(state, /^[0-9a-f]{32}$/);

  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], new RegExp(`^${STATE_COOKIE}=${state};`));
  assert.match(cookies[0], /HttpOnly/);
  assert.match(cookies[0], /Secure/);
  assert.match(cookies[0], /SameSite=Lax/);
  assert.match(cookies[0], /Path=\//);
  assert.match(cookies[0], /Max-Age=600/);
});

test('the numeric id gates the portal, and a matching login with another id is refused', async () => {
  const github = stubGitHub({ login: 'aravinth-earth', id: 111 });

  try {
    const state = '7'.repeat(32);
    const response = await request(
      authorized({ ADMIN_USER_ID: '55803552', ADMIN_LOGIN: 'aravinth-earth' }),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 403, 'the id decides, not the name');
    assert.match(await response.text(), /may not use the operator view/);
  } finally {
    github.restore();
  }
});

test('a matching numeric id signs in even when the login was renamed', async () => {
  const github = stubGitHub({ login: 'someone-renamed', id: 55803552 });

  try {
    const state = '8'.repeat(32);
    const response = await request(
      authorized({ ADMIN_USER_ID: '55803552', ADMIN_LOGIN: 'aravinth-earth' }),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 302, 'the id is the stable half');
  } finally {
    github.restore();
  }
});

test('a state that does not match the cookie is refused and cleared', async () => {
  const github = stubGitHub();

  try {
    const state = 'a'.repeat(32);
    const mismatched = await request(
      authorized(),
      `/auth/callback?code=good-code&state=${'b'.repeat(32)}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );
    assert.equal(mismatched.status, 403);
    assert.match(await mismatched.text(), /could not be verified/);
    assert.equal(github.calls.length, 0, 'GitHub is not asked when the state fails');
    assert.match(mismatched.headers.getSetCookie()[0], new RegExp(`^${STATE_COOKIE}=;`));
    assert.match(mismatched.headers.getSetCookie()[0], /Max-Age=0/);

    const missing = await request(authorized(), `/auth/callback?code=good-code&state=${state}`);
    assert.equal(missing.status, 403);
    assert.ok(!missing.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)));
  } finally {
    github.restore();
  }
});

test('a refused sign-in is the styled notice page, not plain text', async () => {
  const state = 'q'.repeat(32);
  const response = await request(
    authorized(),
    `/auth/callback?code=good-code&state=${'r'.repeat(32)}`,
    { headers: { cookie: `${STATE_COOKIE}=${state}` } }
  );

  assert.equal(response.status, 403);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  const body = await response.text();
  assert.match(body, /<h1>Sign-in refused<\/h1>/);
  assert.match(body, /role="alert"/);
  assert.match(body, /could not be verified/);
});

test('a callback for another login is refused without a session', async () => {
  const github = stubGitHub({ login: 'someone-else' });

  try {
    const state = 'c'.repeat(32);
    const response = await request(
      authorized(),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 403);
    assert.match(await response.text(), /may not use/);

    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /Max-Age=0/);
  } finally {
    github.restore();
  }
});

test('a refused code leaves no session', async () => {
  const github = stubGitHub({ token: null });

  try {
    const state = 'e'.repeat(32);
    const response = await request(
      authorized(),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 403);
    assert.match(await response.text(), /was refused/);
    assert.ok(!response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)));
  } finally {
    github.restore();
  }
});

test('a successful callback sets a signed session and redirects to /', async () => {
  const github = stubGitHub();

  try {
    const state = 'd'.repeat(32);
    const response = await request(
      authorized(),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/');

    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 2, 'the state cookie is cleared and the session is set');
    assert.match(cookies[0], /Max-Age=0/);

    const sessionCookie = cookies.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
    assert.ok(sessionCookie);
    assert.match(sessionCookie, /HttpOnly/);
    assert.match(sessionCookie, /Secure/);
    assert.match(sessionCookie, /SameSite=Lax/);
    assert.match(sessionCookie, /Path=\//);
    assert.match(sessionCookie, /Max-Age=604800/);

    const value = sessionCookie.split(';')[0].slice(SESSION_COOKIE.length + 1);
    assert.match(value, /^\d{1,15}\.[0-9a-f]{64}$/);
    assert.equal(await verifySession(value, SESSION_SECRET), true);

    assert.equal(github.calls.length, 2);
    const [tokenCall, userCall] = github.calls;

    assert.equal(tokenCall.url, 'https://github.com/login/oauth/access_token');
    assert.equal(tokenCall.init.method, 'POST');
    assert.equal(tokenCall.init.headers.accept, 'application/json');

    const body = new URLSearchParams(tokenCall.init.body);
    assert.equal(body.get('client_id'), CLIENT_ID);
    assert.equal(body.get('client_secret'), CLIENT_SECRET);
    assert.equal(body.get('code'), 'good-code');
    assert.equal(body.get('redirect_uri'), `${BASE}/auth/callback`);

    assert.equal(userCall.url, 'https://api.github.com/user');
    assert.equal(userCall.init.headers.authorization, 'Bearer gho_test');

    const wire = JSON.stringify([...response.headers]) + (await response.text());
    assert.ok(!wire.includes('gho_test'), 'the access token is not echoed');
    assert.ok(!wire.includes('good-code'), 'the code is not echoed');
  } finally {
    github.restore();
  }
});

test('both GitHub calls refuse redirects by hand and carry a timeout signal', async () => {
  const github = stubGitHub();

  try {
    const state = '9'.repeat(32);
    const response = await request(
      authorized(),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 302, 'the callback still succeeds with the same answers');
    assert.equal(github.calls.length, 2);

    for (const [name, call] of [
      ['token', github.calls[0]],
      ['user', github.calls[1]]
    ]) {
      /* Workers rejects 'error' outright, so the guarantee is 'manual' plus the status check the
         handler performs before it reads a body. */
      assert.equal(call.init.redirect, 'manual', `the ${name} call refuses redirects`);
      assert.ok(call.init.signal instanceof AbortSignal, `the ${name} call carries a timeout signal`);
      assert.equal(call.init.signal.aborted, false, `the ${name} call starts unexpired`);
    }
  } finally {
    github.restore();
  }
});

test('a callback whose token call times out answers 403 without a session', async () => {
  const github = stubGitHub({ tokenError: new DOMException('timed out', 'AbortError') });

  try {
    const state = 'f'.repeat(32);
    const response = await request(
      authorized(),
      `/auth/callback?code=good-code&state=${state}`,
      { headers: { cookie: `${STATE_COOKIE}=${state}` } }
    );

    assert.equal(response.status, 403);
    assert.match(await response.text(), /could not be completed/);
    assert.equal(github.calls.length, 1, 'the user call is never made');
    assert.ok(
      !response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)),
      'no session is set'
    );
  } finally {
    github.restore();
  }
});

test('GET /auth/logout clears the session and returns to /', async () => {
  const response = await request(authorized(), '/auth/logout');

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/');

  const [cookie] = response.headers.getSetCookie();
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=;`));
  assert.match(cookie, /Max-Age=0/);
});

test('a malformed or foreign cookie is not a session', async () => {
  assert.equal(await verifySession(undefined, SESSION_SECRET), false);
  assert.equal(await verifySession('', SESSION_SECRET), false);
  assert.equal(await verifySession('12345', SESSION_SECRET), false);
  assert.equal(await verifySession(`${Date.now()}.nope`, SESSION_SECRET), false);
  assert.equal(await verifySession(await signSession(Date.now(), 'other-secret'), SESSION_SECRET), false);
  assert.equal(
    await verifySession(await signSession(Date.now() - 8 * 24 * 60 * 60 * 1000, SESSION_SECRET), SESSION_SECRET),
    false
  );
});
