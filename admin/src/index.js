/**
 * Bookmarks operator view — a private Worker bound to the public Worker's Durable Objects.
 *
 * It holds no data of its own. One `GET /api/summary` (and the page at `/`) asks the Registry
 * which account ids exist, asks each account's object for its own counters in parallel, and
 * answers with dates, sizes and counts. Vault content, auth secrets, session tokens and full
 * account ids are never in the JSON answer: a row is identified by the first six hex characters
 * of the SHA-256 of its id. The authenticated page carries a full id only in a hidden field for
 * its action forms.
 *
 * Every route sits behind a GitHub sign-in gate. `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and
 * `SESSION_SECRET` are required: while any of them is missing or empty, or `SESSION_SECRET` is
 * shorter than 32 bytes, the Worker answers 503 on every path and never reads a Durable Object.
 * A session is the cookie `__Host-admin`, holding `<issuedAt>.<hmac>` signed with
 * `SESSION_SECRET`; a malformed or expired cookie is no session.
 * The access token and the authorization code are used once and are never logged, stored or
 * returned.
 */

const GITHUB_AUTHORIZE = 'https://github.com/login/oauth/authorize';
/** The name the audit lines carry. `ADMIN_LOGIN` is the secret; the old var name stays readable. */
function loginName(env) {
  const configured = env.ADMIN_LOGIN ?? env.ALLOWED_LOGIN;
  return typeof configured === 'string' ? configured : '';
}

const GITHUB_TOKEN = 'https://github.com/login/oauth/access_token';
const GITHUB_USER = 'https://api.github.com/user';
const CALLBACK_URL = 'https://admin.332321.xyz/auth/callback';
const USER_AGENT = 'bookmarks-admin';
const GITHUB_TIMEOUT_MS = 5000;

/* A session cookie is an HMAC keyed by SESSION_SECRET: a short key is recoverable from one
   observed cookie, so the minimum is measured in the bytes HMAC actually consumes. */
const MIN_SECRET_BYTES = 32;

import {
  renderNotice,
  SESSION_COOKIE,
  STATE_COOKIE,
  SESSION_MAX_AGE,
  STATE_MAX_AGE,
  csrfToken,
  equal,
  hex,
  signSession,
  verifySession,
  collectSummary,
  renderPage
} from './page.js';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders({ 'content-type': 'application/json; charset=utf-8' })
  });
}

function plain(message, status = 200, cookies = []) {
  const headers = new Headers(
    responseHeaders({ 'content-type': 'text/plain; charset=utf-8' })
  );
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(message, { status, headers });
}

function redirect(location, cookies = []) {
  const headers = new Headers(responseHeaders({ location }));
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status: 302, headers });
}

function responseHeaders(extra = {}) {
  return {
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...extra
  };
}

function isSet(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** The one period the Usage object knows how to answer for. */
function usagePeriod(url) {
  const asked = Number(url.searchParams.get('days'));
  return asked === 7 || asked === 90 ? asked : 30;
}

/** One CSV field: quoted when it has to be, and never read as a spreadsheet formula. */
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The aggregates as a long table: section, name, detail, value. */
function usageCsv(usage, generatedAt, days) {
  const rows = [['section', 'name', 'detail', 'value']];
  rows.push(['summary', 'generated_at', '', new Date(generatedAt).toISOString()]);
  rows.push(['summary', 'period_days', '', days]);
  rows.push(['summary', 'configured', '', usage.configured === true ? 'yes' : 'no']);

  const totals = usage.totals ?? {};
  const totalLabels = {
    vaults: 'reporting_vaults',
    active1: 'active_1d',
    active7: 'active_7d',
    active30: 'active_30d',
    new7: 'new_7d',
    new30: 'new_30d',
    exactVaults: 'exact_count_vaults',
    exactBookmarks: 'exact_count_bookmarks'
  };
  for (const [key, label] of Object.entries(totalLabels)) {
    if (Number.isInteger(totals[key])) rows.push(['summary', label, '', totals[key]]);
  }

  const sync = usage.sync ?? {};
  for (const key of ['on', 'off']) {
    if (Number.isInteger(sync[key])) rows.push(['sync', key, 'vaults', sync[key]]);
  }

  const distributions = [
    ['format', usage.formats, 'format', 'vaults'],
    ['platform', usage.platforms, 'platform', 'vaults'],
    ['tier', usage.tiers, 'tier', 'vaults'],
    ['bookmark_bucket', usage.buckets, 'bucket', 'vaults'],
    ['exact_bucket', usage.exactBuckets, 'bucket', 'vaults'],
    ['app', usage.apps, 'app', 'vaults'],
    ['country', usage.countries, 'country', 'opens']
  ];
  for (const [section, list, key, detail] of distributions) {
    for (const row of Array.isArray(list) ? list : []) {
      rows.push([section, row[key], detail, row[detail]]);
    }
  }

  for (const day of Array.isArray(usage.daily) ? usage.daily : []) {
    for (const key of ['created', 'opened', 'deleted']) {
      if (Number.isInteger(day[key])) rows.push(['daily', day.day, key, day[key]]);
    }
  }

  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** The bytes HMAC consumes, so a multi-byte character counts as the bytes it is encoded to. */
function secretBytes(value) {
  return new TextEncoder().encode(value).length;
}

/** Every route is refused until the three secrets exist and the session key is long enough. */
function configured(env) {
  return (
    isSet(env.GITHUB_CLIENT_ID) &&
    isSet(env.GITHUB_CLIENT_SECRET) &&
    isSet(env.SESSION_SECRET) &&
    secretBytes(env.SESSION_SECRET) >= MIN_SECRET_BYTES
  );
}

/** Why the gate is closed, so the operator fixes the configuration rather than the sign-in. */
function refusal(env) {
  if (isSet(env.SESSION_SECRET) && secretBytes(env.SESSION_SECRET) < MIN_SECRET_BYTES) {
    return `This worker refuses every request: SESSION_SECRET must be at least ${MIN_SECRET_BYTES} bytes.`;
  }
  return 'This worker has no sign-in credentials and refuses every request.';
}

function cookie(request, name) {
  const header = request.headers.get('cookie');
  if (!header) return null;

  for (const part of header.split(';')) {
    const split = part.indexOf('=');
    if (split === -1) continue;
    if (part.slice(0, split).trim() === name) return part.slice(split + 1).trim();
  }

  return null;
}

function cookieHeader(name, value, maxAge) {
  const parts = [
    `${name}=${value}`,
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAge}`
  ];
  if (maxAge === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  return parts.join('; ');
}

function randomState() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

/**
 * A refused sign-in is a page, not a line of plain text: the callback can fail before any operator
 * chrome exists, so it carries the same notice card and the state cookie's clearing instruction.
 */
function signInRefusal(message, clearState, note = 'Start the sign-in again from the operator address.') {
  const headers = new Headers(pageHeaders());
  headers.append('set-cookie', clearState);
  const body = renderNotice('Sign-in refused', message, { back: false, note });
  return new Response(body, { status: 403, headers });
}

async function callback(request, url, env) {
  const clearState = cookieHeader(STATE_COOKIE, '', 0);
  const state = cookie(request, STATE_COOKIE);
  const returned = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';

  if (state === null || state === '' || !equal(returned, state) || code === '') {
    return signInRefusal('The sign-in response could not be verified.', clearState);
  }

  let login;
  let userId = null;
  try {
    const tokenResponse = await fetch(GITHUB_TOKEN, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT
      },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: CALLBACK_URL
      }).toString(),
      /* Workers rejects 'error'; 'manual' plus the status check below is the same guarantee. */
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS)
    });

    if (tokenResponse.status >= 300) {
      return signInRefusal('The sign-in was refused.', clearState);
    }
    const tokenBody = await tokenResponse.json();
    const token = tokenBody?.access_token;
    if (!tokenResponse.ok || typeof token !== 'string' || token === '') {
      return signInRefusal('The sign-in was refused.', clearState);
    }

    const userResponse = await fetch(GITHUB_USER, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': USER_AGENT
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS)
    });
    if (userResponse.status >= 300) {
      return signInRefusal('The sign-in was refused.', clearState);
    }
    const user = await userResponse.json();
    login = user?.login;
    /* The id is the stable half. A login can be renamed and the name then belongs to whoever takes it. */
    userId = Number.isInteger(user?.id) ? user.id : null;
  } catch (error) {
    /* The reason stays in the log and out of the page: a name and a message, never a token or a code. */
    console.error('oauth_error', error?.name ?? 'Error', String(error?.message ?? error).slice(0, 200));
    return signInRefusal('The sign-in could not be completed.', clearState);
  }

  /* Which account may enter is a deployment fact, not source. Two forms are accepted, and the numeric id wins when
     it is set: a login can be renamed, and a renamed login can then belong to somebody else, while the id cannot.
     `ADMIN_LOGIN` / `ALLOWED_LOGIN` stay readable so a deployment that has not been migrated keeps working. */
  const configuredId = Number(env.ADMIN_USER_ID ?? env.ALLOWED_USER_ID ?? 0);
  const configuredLogin = env.ADMIN_LOGIN ?? env.ALLOWED_LOGIN;
  const allowed = typeof configuredLogin === 'string' ? configuredLogin.trim().toLowerCase() : '';

  if (Number.isInteger(configuredId) && configuredId > 0) {
    if (userId !== configuredId) {
      return signInRefusal('This account may not use the operator view.', clearState, 'Sign in with the account this deployment allows.');
    }
  } else if (allowed === '' || typeof login !== 'string' || login.toLowerCase() !== allowed) {
    return signInRefusal('This account may not use the operator view.', clearState, 'Sign in with the account this deployment allows.');
  }

  const session = await signSession(Date.now(), env.SESSION_SECRET);
  return redirect('/', [
    clearState,
    cookieHeader(SESSION_COOKIE, session, SESSION_MAX_AGE)
  ]);
}

/** A form post, forwarded to the Registry that owns the codes and the cap, or to a Vault. */
const ACTIONS = new Set([
  '/invites',
  '/invites/revoke',
  '/cap',
  '/accounts/cap',
  '/accounts/disable',
  '/accounts/enable',
  '/accounts/end'
]);

/* Two shapes, because accounts are created under two names: the phrase's own id (22 base64url characters) and the
   name the signing key commits to (64 lowercase hex), which is what every new account uses. Accepting only the first
   refused the *actions* on every account made since: a disable, an enable or an end answered "not valid" for the very
   ids the page shows. */
const ACCOUNT_ID = /^(?:[A-Za-z0-9_-]{22}|[0-9a-f]{64})$/;

/* The minted codes live in a one-time cookie between the POST and the redirected GET, so the
   operator returns to the same page, with filters and scroll intact, and sees the codes once.
   The cookie is cleared as it is read. */
const MINTED_COOKIE = '__Host-admin-minted';

function mintedCodes(request) {
  const raw = cookie(request, MINTED_COOKIE);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(decodeURIComponent(raw));
    return Array.isArray(parsed?.codes)
      ? parsed.codes.filter((code) => typeof code === 'string' && code !== '').slice(0, 20)
      : [];
  } catch {
    return [];
  }
}

function noticeText(code, fp) {
  const name = fp ? ` #${fp}` : '';
  if (code === 'confirm_delete')
    return `Account${name} was not ended: type DELETE in the confirmation field. Nothing was changed.`;
  if (code === 'invites_refused')
    return 'No code was made: a live code or an account already holds every slot. End an account or revoke a code first.';
  if (code === 'action_refused')
    return 'The vault object refused that action. Nothing was changed; reload and try again.';
  if (code === 'disabled')
    return `Account${name} is disabled. Its server copy and sync are refused until it is enabled; their local vault still opens, and the app names aravinth@332321.xyz as the contact.`;
  if (code === 'enabled') return `Account${name} is enabled again.`;
  if (code === 'cap_changed') return `Account${name} has a new cloud copy limit.`;
  if (code === 'cap_refused') return 'The access settings were not saved: the account cap or cloud limit is not a valid number.';
  if (code === 'ended') return `Account${name} was ended; its copy is gone and its slot is free. The phrase still opens a local copy and could create a new account.`;
  return '';
}

async function action(request, url, env, session) {
  /* A write this page does not offer is refused before its body is read, so a stray post cannot cost a parse. */
  if (!ACTIONS.has(url.pathname)) return json({ error: 'method' }, 405);

  const form = await request.formData();
  const token = String(form.get('csrf') ?? '');
  if (!equal(token, await csrfToken(session, env.SESSION_SECRET))) {
    return new Response(
      renderNotice('That form expired', 'Reload the operator page and try again.'),
      { status: 403, headers: pageHeaders() }
    );
  }

  const registry = env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
  /* An action is already done by the time this is called. A registry that cannot write the line
     must not make the operator repeat the action, so a refused audit stays a missing line. */
  const audit = (action, target = '', detail = '') =>
    registry
      .fetch(
        new Request('https://registry/audit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, target, detail, by: loginName(env) })
        })
      )
      .catch(() => null);

  if (url.pathname.startsWith('/accounts/')) {
    const id = String(form.get('id') ?? '');
    const fp = String(form.get('fp') ?? '');
    if (!ACCOUNT_ID.test(id)) {
      return new Response(renderNotice('No such account', 'The account id in the form is not valid.'), {
        status: 400,
        headers: pageHeaders()
      });
    }

    const secret = typeof env.VAULT_ADMIN_SECRET === 'string' ? env.VAULT_ADMIN_SECRET : '';
    if (secret === '') {
      return new Response(
        renderNotice(
          'Operator actions are not configured',
          'Set VAULT_ADMIN_SECRET on this Worker and ADMIN_SECRET on bookmarks to the same value.'
        ),
        { status: 503, headers: pageHeaders() }
      );
    }

    const stub = env.VAULTS.get(env.VAULTS.idFromName(id));
    const call = (path, body) =>
      stub.fetch(
        new Request(`https://vault${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-admin-secret': secret },
          body: JSON.stringify(body)
        })
      );

    if (url.pathname === '/accounts/end') {
      if (String(form.get('confirm') ?? '').trim() !== 'DELETE') {
        const state = String(form.get('state') ?? 'all');
        const q = String(form.get('q') ?? '');
        const params = new URLSearchParams({ notice: 'confirm_delete', fp });
        if (state === 'active' || state === 'disabled') params.set('state', state);
        if (q !== '') params.set('q', q);
        return redirect(`/accounts?${params.toString()}`);
      }
      const answer = await call('/admin-delete', { by: loginName(env) });
      if (!answer.ok) {
        return new Response(
          renderNotice('The account was not ended', 'The vault object refused the request.'),
          { status: 502, headers: pageHeaders() }
        );
      }
      await audit('end_account', fp);
      return redirect(`/accounts?notice=ended&fp=${encodeURIComponent(fp)}`);
    }

    if (url.pathname === '/accounts/cap') {
      const capChars = Number(form.get('capChars') ?? 0);
      const answer = await call('/admin-cap', { capChars });
      if (!answer.ok) {
        return new Response(
          renderNotice('The cloud limit was not changed', 'The vault object refused the request.'),
          { status: 502, headers: pageHeaders() }
        );
      }
      await audit('set_account_cap', fp, String(capChars));
      const state = String(form.get('state') ?? 'all');
      const q = String(form.get('q') ?? '');
      const sort = String(form.get('sort') ?? 'fingerprint');
      const params = new URLSearchParams({ notice: 'cap_changed', fp });
      if (state === 'active' || state === 'disabled') params.set('state', state);
      if (q !== '') params.set('q', q);
      if (sort !== 'fingerprint') params.set('sort', sort);
      return redirect(`/accounts/${encodeURIComponent(id)}?${params.toString()}`);
    }

    if (url.pathname === '/accounts/enable') {
      const answer = await call('/admin-enable', { by: loginName(env) });
      if (!answer.ok) {
        return new Response(
          renderNotice('The account was not enabled', 'The vault object refused the request.'),
          { status: 502, headers: pageHeaders() }
        );
      }
      await audit('enable_account', fp);
      return redirect(`/accounts?notice=enabled&fp=${encodeURIComponent(fp)}`);
    }

    const reason = String(form.get('reason') ?? '').trim().slice(0, 200);
    const answer = await call('/admin-disable', { reason, by: loginName(env) });
    if (!answer.ok) {
      return new Response(
        renderNotice('The account was not disabled', 'The vault object refused the request.'),
        { status: 502, headers: pageHeaders() }
      );
    }
    await audit('disable_account', fp, reason);
    return redirect(`/accounts?notice=disabled&fp=${encodeURIComponent(fp)}`);
  }

  const post = (path, body) =>
    registry.fetch(
      new Request(`https://registry${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    );

  if (url.pathname === '/invites') {
    const count = Number(form.get('count') ?? 1);
    const days = Number(form.get('days') ?? 7);
    const state = String(form.get('state') ?? 'all');
    const q = String(form.get('q') ?? '');
    const askedCodes = String(form.get('codes') ?? 'all');
    const codeFilter = ['live', 'used', 'expired'].includes(askedCodes) ? askedCodes : 'all';
    const answer = await post('/invites/new', { count, days });

    const params = new URLSearchParams({ notice: 'invites_refused' });
    if (state === 'active' || state === 'disabled') params.set('state', state);
    if (q !== '') params.set('q', q);
    if (codeFilter !== 'all') params.set('codes', codeFilter);
    if (!answer.ok) return redirect(`/invites?${params.toString()}`);

    const made = await answer.json();
    const codes = Array.isArray(made.codes) ? made.codes.filter((code) => typeof code === 'string') : [];
    await audit('mint_invites', 'invites', `${codes.length} of ${count} for ${days} day(s)`);
    /* The codes are shown once. They ride a short one-time cookie to the redirected page, which
       clears it as it reads, so the operator keeps the filters and the scroll position. */
    const cookie = cookieHeader(
      MINTED_COOKIE,
      encodeURIComponent(JSON.stringify({ codes })),
      120
    );
    const next = new URLSearchParams({ minted: '1' });
    if (state === 'active' || state === 'disabled') next.set('state', state);
    if (q !== '') next.set('q', q);
    if (codeFilter !== 'all') next.set('codes', codeFilter);
    return redirect(`/invites?${next.toString()}`, [cookie]);
  }

  if (url.pathname === '/invites/revoke') {
    const id = String(form.get('id') ?? '');
    const askedCodes = String(form.get('codes') ?? 'all');
    const codeFilter = ['live', 'used', 'expired'].includes(askedCodes) ? askedCodes : 'all';
    const answer = await post('/invites/revoke', { id });
    if (answer.ok) await audit('revoke_invite', id);
    return redirect(codeFilter === 'all' ? '/invites' : `/invites?codes=${codeFilter}`);
  }

  if (url.pathname === '/cap') {
    const maxAccounts = Number(form.get('maxAccounts') ?? 0);
    const askedDefault = String(form.get('defaultCapChars') ?? '').trim();
    const defaultCapChars = askedDefault === '' ? undefined : Number(askedDefault);
    const answer = await post('/settings', defaultCapChars === undefined
      ? { maxAccounts }
      : { maxAccounts, defaultCapChars });
    if (!answer.ok) return redirect('/invites?notice=cap_refused');
    await audit('set_cap', 'cap', defaultCapChars === undefined
      ? `accounts ${maxAccounts}`
      : `accounts ${maxAccounts}, new account limit ${defaultCapChars}`);
    return redirect('/invites?notice=cap_changed');
  }

  return json({ error: 'not_found' }, 404);
}

function pageHeaders() {
  return responseHeaders({
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  });
}

export default {
  async fetch(request, env) {
    if (!configured(env)) {
      return new Response(
        renderNotice('Operator is not configured', refusal(env), {
          back: false,
          note: 'Set the Worker’s sign-in secrets (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and SESSION_SECRET), then deploy it again.'
        }),
        { status: 503, headers: pageHeaders() }
      );
    }

    const url = new URL(request.url);

    if (url.pathname === '/auth' || url.pathname === '/auth/callback' || url.pathname === '/auth/logout') {
      if (request.method !== 'GET') return json({ error: 'method' }, 405);

      if (url.pathname === '/auth') {
        const state = randomState();
        const target = new URL(GITHUB_AUTHORIZE);
        target.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
        target.searchParams.set('redirect_uri', CALLBACK_URL);
        target.searchParams.set('scope', '');
        target.searchParams.set('state', state);

        return redirect(target.toString(), [
          cookieHeader(STATE_COOKIE, state, STATE_MAX_AGE)
        ]);
      }

      if (url.pathname === '/auth/callback') return callback(request, url, env);

      return redirect('/', [cookieHeader(SESSION_COOKIE, '', 0)]);
    }

    const session = cookie(request, SESSION_COOKIE);
    if (!(await verifySession(session, env.SESSION_SECRET))) {
      if (url.pathname.startsWith('/api/')) return json({ error: 'unauthorized' }, 401);
      return redirect('/auth');
    }

    /* The three actions a session may take. Everything else is a read. */
    if (request.method === 'POST') return action(request, url, env, session);

    if (request.method !== 'GET') {
      return json({ error: 'method' }, 405);
    }

    if (url.pathname === '/api/summary') {
      try {
        return json(await collectSummary(env));
      } catch {
        return json({ error: 'upstream_unavailable' }, 502);
      }
    }

    if (url.pathname === '/usage.csv') {
      try {
        const days = usagePeriod(url);
        const summary = await collectSummary(env, Date.now(), { page: 'usage', usageDays: days });
        const stamp = new Date(summary.generatedAt).toISOString().slice(0, 10);
        return new Response(usageCsv(summary.usage ?? {}, summary.generatedAt, days), {
          status: 200,
          headers: responseHeaders({
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="bookmarks-usage-${days}d-${stamp}.csv"`
          })
        });
      } catch {
        return plain('The usage counts could not be read. Reload the page and try again.', 502);
      }
    }

    const detailMatch = url.pathname.match(/^\/accounts\/([^/]+)$/);
    if (url.pathname === '/' || url.pathname === '/accounts' || url.pathname === '/usage' || url.pathname === '/invites' || detailMatch) {
      try {
        let accountId = null;
        if (detailMatch) {
          try {
            accountId = decodeURIComponent(detailMatch[1]);
          } catch {
            accountId = detailMatch[1];
          }
        }
        const page = accountId ? 'accounts' : url.pathname === '/usage' ? 'usage' : url.pathname === '/invites' ? 'invites' : 'accounts';
        const usageDays = usagePeriod(url);
        const summary = await collectSummary(env, Date.now(), { includeIds: true, page, usageDays });
        const csrf = await csrfToken(session, env.SESSION_SECRET);
        const state = url.searchParams.get('state') ?? 'all';
        const q = url.searchParams.get('q') ?? '';
        const sort = url.searchParams.get('sort') ?? 'fingerprint';
        const codes = url.searchParams.get('codes') ?? 'all';
        const notice = noticeText(url.searchParams.get('notice'), url.searchParams.get('fp'));
        const operator = loginName(env);
        const minted = mintedCodes(request);
        const headers = new Headers(pageHeaders());
        if (cookie(request, MINTED_COOKIE)) {
          headers.append('set-cookie', cookieHeader(MINTED_COOKIE, '', 0));
        }
        return new Response(renderPage(summary, { csrf, state, q, notice, operator, minted, page, sort, accountId, codes }), {
          status: 200,
          headers
        });
      } catch {
        return new Response(
          renderNotice(
            'The accounts could not be read',
            'The Registry or one of the account objects refused the request. Reload to try again; if it keeps failing, check that the bookmarks Worker and its Durable Objects are deployed on this account.'
          ),
          { status: 502, headers: pageHeaders() }
        );
      }
    }

    return json({ error: 'not_found' }, 404);
  }
};
