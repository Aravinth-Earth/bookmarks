/**
 * The one date format the page uses.
 *
 * Absolute strings are asserted against one fixed zone so the test does not depend on the machine's,
 * and relative hints are measured against a fixed `now` rather than the wall clock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { formatTimestamp, relativeHint, tableHint, renderPage } from '../src/page.js';

/* The page prints IST (UTC+05:30), fixed in the formatter, so these constants are stated in UTC
   and the expectations below add the offset by hand rather than trusting the same shift twice. */
const T = 1_700_000_000_000; // 2023-11-14 22:13 UTC = 2023-11-15 03:43 IST
const LAST = T + 100_000_000; // 2023-11-16 02:00 UTC = 2023-11-16 07:30 IST
const GENERATED = T + 200_000_000; // 2023-11-17 05:46 UTC = 2023-11-17 11:16 IST

function page(overrides = {}, options = {}, extras = {}) {
  return renderPage({
    generatedAt: GENERATED,
    count: 1,
    max: 50,
    reachable: 1,
    totals: { ctChars: 42_000, capChars: 160_000, sessions: 2, disabled: 0 },
    accounts: [
      {
        id: 'A'.repeat(22),
        fingerprint: 'abcdef',
        available: true,
        plan: 'free',
        via: 'invite',
        units: 0,
        ctChars: 42_000,
        capChars: 160_000,
        usedPercent: 26,
        vaultVersion: 4,
        sessions: 2,
        disabled: null,
        firstSetupAt: T,
        lastSignInAt: LAST,
        ...overrides
      }
    ],
    actions: true,
    invites: [],
    ...extras
  }, options);
}

/* One live code, so both tables exist in the markup. */
const ONE_CODE = [{ id: 'a1b2c3d4', state: 'live', createdAt: T, expiresAt: LAST }];

test('a timestamp is a date with hours and minutes, in IST', () => {
  assert.equal(formatTimestamp(T), '2023-11-15 03:43');
  assert.equal(formatTimestamp(GENERATED), '2023-11-17 11:16');
});

test('a missing timestamp is an explicit dash', () => {
  for (const value of [undefined, null, 0, Number.NaN, '1700000000000']) {
    assert.equal(formatTimestamp(value), '—');
  }
});

test('the relative hint names the distance from now, in both directions', () => {
  assert.equal(relativeHint(T, T + 60_000), '1 minute ago');
  assert.equal(relativeHint(T, T + 3 * 3_600_000), '3 hours ago');
  assert.equal(relativeHint(T, T + 3 * 86_400_000), '3 days ago');
  assert.equal(relativeHint(T, T - 2 * 86_400_000), 'in 2 days');
  assert.equal(relativeHint(null, T), '');
});

test('the table hint is short enough for one cell, and still names direction', () => {
  assert.equal(tableHint(T, T), 'now');
  assert.equal(tableHint(T, T + 5 * 60_000), '5m ago');
  assert.equal(tableHint(T, T + 3 * 3_600_000), '3h ago');
  assert.equal(tableHint(T, T + 3 * 86_400_000), '3d ago');
  assert.equal(tableHint(T, T - 2 * 86_400_000), 'in 2d');
  assert.equal(tableHint(null, T), '');
});

test('a row shows last sign-in with hours, minutes and a hint; first setup is in the detail', () => {
  const html = page();

  assert.match(html, /<td data-label="Last sign-in">2023-11-16 07:30<span class="sub">1d ago<\/span><\/td>/);
  const detail = page({}, { accountId: 'A'.repeat(22) });
  assert.match(detail, /First setup<\/span><strong>2023-11-15 03:43/);
});

test('the cloud column tells a paused copy from an idle one', () => {
  const paused = page({ pausedAt: GENERATED - 3_600_000, updatedAt: GENERATED - 7_200_000 }, {});
  assert.match(paused, /<td data-label="Cloud"><span class="chip soon">paused<\/span>/);
  assert.match(paused, /paused 1h ago/);

  const idle = page({ pausedAt: null, updatedAt: GENERATED - 40 * 86_400_000 }, {});
  assert.match(idle, /<td data-label="Cloud"><span class="chip expired">idle<\/span>/);

  const never = page({ pausedAt: null, updatedAt: null }, {});
  assert.match(never, /<td data-label="Cloud"><span class="chip unavailable">no copy<\/span>/);
});

test('the table says which places are on v1 and whether the blob is still kept', () => {
  const v1 = page({
    protocol: 'v1',
    places: { total: 2, active: 1, signedIn: 1, v1: 2, v2: 0 },
    blob: true,
    blobRetiredAt: null
  });
  assert.match(v1, /v1 2 · v2 0/, 'both places report v1');
  assert.match(v1, /blob kept/);

  const lastOne = page({
    protocol: 'v2',
    places: { total: 2, active: 0, signedIn: 2, v1: 0, v2: 2 },
    blob: false,
    blobRetiredAt: GENERATED
  });
  assert.match(lastOne, /v1 0 · v2 2/, 'the last place switched to v2');
  assert.match(lastOne, /blob retired/);
});

test('the request strip states the alert thresholds and the one already crossed', () => {
  const under = page({}, {}, {
    today: { requests: 500, reads: 400, writes: 100, conflicts: 0, throttles: 0, allowance: 100_000, usedPercent: 1, alerts: [] }
  });
  assert.match(under, /Alert at 70% and 90%\./);
  assert.doesNotMatch(under, /alert at 70%/);

  const crossed = page({}, {}, {
    today: { requests: 80_000, reads: 70_000, writes: 10_000, conflicts: 0, throttles: 0, allowance: 100_000, usedPercent: 80, alerts: [70] }
  });
  assert.match(crossed, /alert at 70%/);
});

test('the page has no trial or read-only columns any more', () => {
  const html = page();

  assert.doesNotMatch(html, /Trial ends/i);
  assert.doesNotMatch(html, /Read-only/i);
  assert.match(html, /<span class="chip active">active<\/span>/);
});

test('the detail says how the account was admitted', () => {
  const detail = (overrides) =>
    page(overrides, { accountId: 'A'.repeat(22) });
  assert.match(detail({}), /Admitted<\/span><strong>invite code/, 'the detail is named');
  assert.match(detail({ via: 'paid' }), /Admitted<\/span><strong>paid/);
});

test('the summary panel and the table share the format, and the zone is stated once', () => {
  const html = page();

  assert.match(html, /generated 2023-11-17 11:16/);
  assert.equal((html.match(/IST/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<script|<link|@import|fonts\./i);
});

test('the page offers the account controls, and every form carries the session token', () => {
  const html = page({}, { csrf: 'token-123' });

  assert.match(html, /action="\/accounts\/disable"/);
  assert.match(html, /action="\/accounts\/end"/);
  assert.match(html, /name="csrf" value="token-123"/);
});

test('a disabled row says so, offers enable, and keeps the operator reason', () => {
  const html = page({ disabled: { at: T, reason: 'spam', by: 'operator' } }, { csrf: 't' });

  assert.match(html, /class="chip disabled"/);
  assert.match(html, /spam/);
  assert.match(html, /action="\/accounts\/enable"/);
  assert.doesNotMatch(html, /action="\/accounts\/disable"/);
});

test('the filter and the notice are echoed back', () => {
  const html = page({}, { state: 'disabled', q: 'abcdef', notice: 'Account #abcdef is disabled.', csrf: 't' });

  assert.match(html, /<option value="disabled" selected>/);
  assert.match(html, /name="q" value="abcdef"/);
  assert.match(html, /Account #abcdef is disabled\./);
});

/*
 * Structure, names and width. The page has no script, so everything a screen reader needs has
 * to be in the markup the Worker sends: a caption, column scopes, a label for every control,
 * and a name on an action that says which account it acts on.
 */

/** Every control that must carry a name: inputs that are not hidden, selects and buttons. */
function namedControls(html) {
  const controls = [];
  const tag = /<(input|select|button)\b([^>]*)>/gi;
  let match;

  while ((match = tag.exec(html)) !== null) {
    const kind = match[1].toLowerCase();
    if (kind === 'input' && /type="hidden"/.test(match[2])) continue;

    let text = '';
    if (kind === 'button') {
      const close = html.indexOf('</button>', tag.lastIndex);
      text = close === -1 ? '' : html.slice(tag.lastIndex, close);
    }

    controls.push({ tag: kind, attrs: match[2], text });
  }

  return controls;
}

test('both tables have a caption and column scopes, and each row is headed by its fingerprint', () => {
  const html = page({}, { csrf: 't' }, { invites: ONE_CODE });

  assert.match(html, /<caption>Accounts on this server<\/caption>/);
  assert.match(html, /<caption>Invite codes<\/caption>/);
  assert.equal((html.match(/scope="col"/g) ?? []).length, 15, 'ten account columns and five code columns');
  assert.match(html, /<th scope="row"><code>abcdef<\/code><span class="sub account-id">A{22}<\/span><a class="sub detail-link"/);
  assert.match(html, /<th scope="row"><code>a1b2c3d4<\/code><\/th>/);
  /* The count is outside the scroller, so it is never clipped by a wide table on a phone. */
  assert.match(html, /<p class="table-note">1 shown of 1 accounts · 1 of 50 slots used<\/p>/);
});

test('invite codes filter by state, and a live code near expiry says so', () => {
  const invites = [
    { id: 'live0001', state: 'live', createdAt: T, expiresAt: GENERATED + 2 * 3_600_000 },
    { id: 'used0002', state: 'used', createdAt: T - 86_400_000, expiresAt: T },
    { id: 'gone0003', state: 'expired', createdAt: T - 172_800_000, expiresAt: T - 86_400_000 }
  ];
  const html = page({}, { page: 'invites', codes: 'live' }, { invites });

  assert.match(html, /<a href="\/invites\?codes=live" aria-current="page">Live 1<\/a>/);
  assert.match(html, /Live 1/);
  assert.match(html, /Used 1/);
  assert.match(html, /Expired 1/);
  assert.match(html, /1 shown of 3 made/);
  assert.match(html, /<span class="chip soon">expiring<\/span>/);
  assert.match(html, /live0001/);
  assert.match(html, /<td class="actions" data-label="Actions">/);
  assert.match(html, /<button type="submit" class="revoke">Revoke/);
  assert.doesNotMatch(html, /used0002/);
  assert.doesNotMatch(html, /gone0003/);

  const used = page({}, { page: 'invites', codes: 'used' }, { invites });
  assert.match(used, /used0002/);
  assert.doesNotMatch(used, /live0001/);
});

test('every form control has an accessible name', () => {
  const html = page({ disabled: { at: T, reason: 'spam' } }, { csrf: 't' });
  const labelled = new Set(
    [...html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)].map((match) => match[1])
  );

  const controls = namedControls(html);
  assert.ok(controls.length >= 9, 'the page renders its controls');

  for (const { tag, attrs, text } of controls) {
    if (tag === 'button') {
      assert.ok(text.replace(/<[^>]*>/g, '').trim().length > 0, `button ${attrs} is named by its text`);
      continue;
    }

    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    assert.ok(id, `${tag} has an id so a label can point at it`);
    assert.ok(labelled.has(id), `a <label for="${id}"> names it`);
  }
});

test('an action names the account it acts on', () => {
  const html = page({}, { csrf: 't' });

  assert.match(html, /<summary>Disable…<span class="visually-hidden"> account abcdef<\/span><\/summary>/);
  assert.match(html, /<summary>End account…<span class="visually-hidden"> abcdef<\/span><\/summary>/);
  assert.match(html, /<button type="submit">Disable account<span class="visually-hidden"> abcdef<\/span><\/button>/);
  assert.match(html, /<button type="submit" class="danger">End account<span class="visually-hidden"> abcdef<\/span><\/button>/);
  assert.match(html, /id="reason-abcdef"/);
  assert.match(html, /id="confirm-abcdef"/);
});

test('an account has a detail page with its full id and actions', () => {
  const html = page({}, { csrf: 't', accountId: 'A'.repeat(22) });

  assert.match(html, /<section id="account-detail"/);
  assert.match(html, /<code class="account-id">A{22}<\/code>/);
  assert.match(html, /← Back to accounts/);
  assert.match(html, /action="\/accounts\/disable"/);
  assert.match(html, /action="\/accounts\/end"/);
});

test('the summary is a compact strip of chips, not four large cards', () => {
  const html = page();

  assert.match(html, /<div class="kpis" aria-label="Accounts summary">/);
  for (const label of ['accounts', 'disabled', 'places']) {
    assert.match(html, new RegExp(label));
  }
});

test('the size meter reads usedPercent, not a field that does not exist', () => {
  const html = page();
  assert.match(html, /--used: 26%/, 'the row says 26% and the meter reflects it');
});

test('the usage section shows opted-in aggregates and never an account id', () => {
  const usage = {
    configured: true,
    range: 7,
    totals: { vaults: 120, active1: 12, active7: 48, active30: 100, new7: 7, new30: 31, exactVaults: 10, exactBookmarks: 1370 },
    sync: { on: 80, off: 40 },
    formats: [{ format: 'argon2id-v1', vaults: 118 }, { format: 'pbkdf2-v1', vaults: 2 }],
    apps: [{ app: '0.1.0', vaults: 120 }],
    platforms: [{ platform: 'mobile', vaults: 70 }, { platform: 'desktop', vaults: 50 }],
    tiers: [{ tier: 'basic', vaults: 110 }, { tier: 'detail', vaults: 10 }],
    buckets: [{ bucket: '51-200', vaults: 90 }, { bucket: '201-500', vaults: 30 }],
    exactBuckets: [{ bucket: '51-200', vaults: 10 }],
    countries: [{ country: 'US', opens: 200 }, { country: 'DE', opens: 90 }]
  };
  const html = page({}, { csrf: 't', page: 'usage' }, { usage });

  assert.match(html, /<section id="usage"/);
  assert.match(html, /120<\/strong> reporting vaults/);
  assert.match(html, /argon2id-v1/);
  assert.match(html, /50%|80/);
  assert.match(html, /US/);
  assert.match(html, /<a href="\/usage\?days=7" aria-current="page">7d<\/a>/);
  assert.match(html, /<a class="export" href="\/usage.csv\?days=7">Download CSV<\/a>/);
  assert.match(html, /Opened · 7d/);
  assert.match(html, /Countries · 7d/);
  assert.match(html, /Exact counts/);
  assert.match(html, /Consent level/);
  assert.match(html, /Private and T1 only are not reported/);
});

test('the daily chart fills quiet days instead of stretching one bar across the period', () => {
  const usage = {
    configured: true,
    range: 7,
    totals: { vaults: 1, exactVaults: 0 },
    sync: { on: 1, off: 0 },
    formats: [], apps: [], platforms: [], tiers: [], buckets: [], exactBuckets: [], countries: [],
    daily: [{ day: '2023-11-17', opened: 5, created: 1, deleted: 0 }]
  };
  const html = page({}, { page: 'usage' }, { usage });

  assert.equal(
    (html.match(/class="day-bar(?: is-empty)?"/g) ?? []).length,
    7,
    'one bar for each day in the period'
  );
  assert.equal((html.match(/class="day-bar is-empty"/g) ?? []).length, 6, 'quiet days are gaps, not short bars');
  assert.match(html, /--h: 0%/, 'a zero day has no height');
  assert.match(html, /<strong>5<\/strong> opens · busiest day 2023-11-17 \(5\)/, 'the chart says the total and the best day');
  assert.match(html, /2023-11-11/, 'the chart starts at the beginning of the period');
  assert.match(html, /title="2023-11-17: 5 opens"/);
});

test('the accounts page names who did what, and escapes the reason', () => {
  const html = page({}, {}, {
    audit: [{
      at: T,
      action: 'disable_account',
      by: 'operator',
      target: 'abcdef',
      detail: '<script>not markup</script>'
    }]
  });

  assert.match(html, /<section id="audit"/);
  assert.match(html, /Disabled an account/);
  assert.match(html, /<code>abcdef<\/code>/);
  assert.match(html, /operator/);
  assert.match(html, /&lt;script&gt;not markup&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /\.audit-what \{ grid-column: 1 \/ -1; \}/, 'the action uses the full card on a phone');
  assert.match(html, /\.audit-list li > code \{ grid-column: 1 \/ -1; \}/, 'so does its target');

  const usage = page({}, { page: 'usage' }, {
    usage: { configured: true, totals: { vaults: 0 } },
    audit: [{ at: T, action: 'disable_account', by: 'operator', target: 'abcdef' }]
  });
  assert.doesNotMatch(usage, /Recent operator actions/, 'the usage page does not repeat the log');
});

test('the two empty states ask for different things', () => {
  const nothing = renderPage({
    generatedAt: GENERATED,
    count: 0,
    max: 50,
    reachable: 0,
    totals: { ctChars: 0, capChars: 0, sessions: 0, disabled: 0 },
    accounts: [],
    actions: true,
    invites: []
  });

  assert.match(nothing, /No accounts are enrolled yet/);
  assert.doesNotMatch(nothing, /matches this filter/);
  assert.match(nothing, /No codes have been made\./);

  const filtered = page({}, { q: 'zzzzzz' });
  assert.match(filtered, /No account matches this filter: 0 shown of 1\./);
  assert.match(filtered, /<a href="\/accounts">Clear the filter<\/a>/);
  assert.doesNotMatch(filtered, /<caption>Accounts/);
});

test('an unreadable object is a row that says what is missing, and a banner that counts it', () => {
  const html = renderPage({
    generatedAt: GENERATED,
    count: 1,
    max: 50,
    reachable: 0,
    totals: { ctChars: 0, capChars: 0, sessions: 0, disabled: 0 },
    accounts: [{ fingerprint: 'abcdef', available: false, status: 503 }],
    actions: false,
    invites: []
  });

  assert.match(html, /<tr class="is-unavailable">/);
  assert.match(html, /<th scope="row"><code>abcdef<\/code><span class="sub">unavailable<\/span><\/th>/);
  assert.match(html, /This account's object refused the read \(HTTP 503\)/);
  assert.match(html, /left out of the totals/);
  assert.match(html, /1 of 1 account objects could not be read/);
});

test('a new code is shown once on the same page, in a readonly field and no script', () => {
  const html = page({}, { csrf: 't', minted: ['code-one'] });

  assert.match(html, /<section class="minted" role="status" aria-live="polite"/);
  assert.match(html, /<input readonly value="code-one" aria-label="New invite code" \/>/);
  assert.doesNotMatch(html, /<script/i, 'the show-once panel needs no script and is not blocked by the CSP');
});

test('a notice is announced and takes focus, and no notice is drawn when there is none', () => {
  assert.match(
    page({}, { notice: 'Account #abcdef is disabled.', csrf: 't' }),
    /<p class="notice" role="status" tabindex="-1" autofocus>/
  );
  assert.doesNotMatch(page(), /class="notice"/);
});

test('the page says what disable and end cannot do, and where to write', () => {
  const html = page({}, { csrf: 't' });

  assert.match(html, /local copy still opens/);
  assert.match(html, /Not reversible; their local copy survives\./);
  assert.match(html, /aravinth@332321\.xyz/);
  assert.match(html, /href="mailto:aravinth@332321\.xyz"/);
});

test('the page is still a no-script document under a default-src none policy', () => {
  const html = page({}, { csrf: 't' });

  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handler');
  assert.doesNotMatch(html, /@import/i);
});

/*
 * There is no browser in this repository, so the narrow-width guarantee is asserted against
 * the markup rather than a rendered viewport: the page must not size itself past the screen,
 * and the only thing wider than a phone is a table, which brings its own scroll region.
 */
test('nothing wide escapes a scroll region, so the page cannot scroll sideways at 390px', () => {
  const html = page({}, { csrf: 't' }, { invites: ONE_CODE });

  assert.doesNotMatch(html, /100vw/);
  for (const [, value] of html.matchAll(/(?:^|[;{\s])width:\s*([\d.]+)px/gm)) {
    assert.ok(Number(value) <= 320, `no fixed width of ${value}px is wider than the narrowest phone`);
  }
  for (const [, value] of html.matchAll(/(?:^|[;{\s])min-width:\s*([\d.]+)px/gm)) {
    assert.ok(Number(value) <= 320, `no minimum width of ${value}px is wider than the narrowest phone`);
  }

  const tables = (html.match(/<table\b/g) ?? []).length;
  const regions = (html.match(/<div class="scroll-region"/g) ?? []).length;
  assert.equal(tables, 2, 'the accounts table and the codes table');
  assert.equal(regions, tables, 'each table has its own horizontal scroller');
  assert.equal(
    (html.match(/<div class="scroll-region"[^>]*>\s*<table\b/g) ?? []).length,
    tables,
    'no table sits outside a scroller'
  );

  assert.match(html, /\.scroll-region \{ overflow-x: auto; max-width: 100%/);
  assert.doesNotMatch(html, /class="scroll-hint"/, 'the dead scroll hint is gone');
  assert.match(html, /body \{[^}]*overflow-wrap: break-word/);

  for (const [, attrs] of html.matchAll(/<div class="scroll-region"([^>]*)>/g)) {
    assert.match(attrs, /tabindex="0"/, 'a keyboard user can reach and scroll it');
    assert.match(attrs, /aria-label="[^"]+"/, 'and it is named');
  }
});

test('the page has a heading for each section and a skip link that resolves', () => {
  const html = page();

  assert.match(html, /<a class="skip" href="#accounts">Skip to accounts<\/a>/);
  assert.match(html, /<section id="accounts" tabindex="-1">/);
  assert.match(html, /<h1>Operator<\/h1>/);
  assert.match(html, /<h2>Accounts<\/h2>/);
  assert.match(html, /<h2>Access<\/h2>/);
  assert.match(html, /<h2>Invite codes<\/h2>/);
});

test('the accounts scroller is a real boundary, and the cards are not clipped', () => {
  const html = page();

  /* Without containment a wide table widened the document even though the box scrolled: at 1200 the page had a
     horizontal scrollbar of 251 px beside a table that scrolled correctly on its own. */
  assert.match(html, /\.scroll-region \{[^}]*contain: paint/);
  /* On a phone the table becomes cards in the same element; clipping there would cut the cards' own text. */
  assert.match(html, /@media \(max-width: 48rem\)[\s\S]*?\.scroll-region \{[^}]*contain: none/);
  /* The long size line wraps in a card instead of running past it (it was 36 px wide of its column at 320). */
  assert.match(html, /@media \(max-width: 48rem\)[\s\S]*?\.size-line \{ white-space: normal/);
});
