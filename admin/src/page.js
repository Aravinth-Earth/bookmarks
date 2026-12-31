/**
 * The parts of the operator view that hold no request: the session cookie helpers, the reader
 * that asks the account objects for their counters, and the page itself.
 *
 * They live here, apart from `index.js`, because a Worker's entry module may export nothing but
 * its handler — a named export is read by the runtime as another handler and the module refuses
 * to start.
 */

import { DEFAULT_CAP_CHARS, MAX_CAP_CHARS, MIN_CAP_CHARS } from '../../src/caps.js';

const REGISTRY_HOST = 'https://registry';
const VAULT_HOST = 'https://vault';
const USAGE_HOST = 'https://usage';

export const SESSION_COOKIE = '__Host-admin';
export const STATE_COOKIE = '__Host-admin-state';
export const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
export const STATE_MAX_AGE = 10 * 60;

/* Six hex characters: 24 bits, a collision is not a concern at this scale, and the id itself
   is never printed. */
const FINGERPRINT_CHARS = 6;

const encoder = new TextEncoder();

export function hex(bytes) {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return hex(new Uint8Array(signature));
}

/** Constant-time comparison of two same-purpose strings. */
export function equal(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index];
  return difference === 0;
}

export async function signSession(issuedAt, secret) {
  const payload = String(issuedAt);
  return `${payload}.${await hmacHex(secret, payload)}`;
}

export async function verifySession(value, secret, now = Date.now()) {
  if (typeof value !== 'string') return false;
  const dot = value.indexOf('.');
  if (dot <= 0) return false;

  const payload = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  if (!/^\d{1,15}$/.test(payload) || !/^[0-9a-f]{64}$/.test(signature)) return false;

  if (!equal(signature, await hmacHex(secret, payload))) return false;

  const age = now - Number(payload);
  return age >= 0 && age < SESSION_MAX_AGE * 1000;
}

/**
 * The per-session form token.
 *
 * It is derived from the signed session and the server secret, so it needs no storage and cannot
 * be guessed by a page on another origin: the session cookie is HttpOnly and SameSite, and a
 * forged post carries no token. Every form on the page names it.
 */
export async function csrfToken(session, secret) {
  return hmacHex(secret, `csrf:${session}`);
}

/**
 * A short name for an account, keyed by the session secret.
 *
 * An unkeyed digest of an id is computable by anyone holding a candidate id — and the id is a fast hash of the phrase,
 * so a leaked page of plain digests would be a page of guesses waiting to be checked. Keying it means only this Worker
 * can produce a name for a row, and the name still separates rows and finds one when typed into the filter.
 */
async function fingerprint(accountId, secret) {
  const digest = await hmacHex(secret, `fp:${accountId}`);
  return digest.slice(0, FINGERPRINT_CHARS);
}

/* The Registry's account-id shape, the same one the form handler checks: 22 characters of the
   base64url alphabet. An id outside it is not an account, and a digest of whatever JSON carried
   it would name a row that cannot exist. */
/* The same two shapes the actions accept: the phrase's own id and the name a signing key commits to. A row whose id
   is neither is still marked unavailable, which is what that marking is for. */
const ACCOUNT_ID = /^(?:[A-Za-z0-9_-]{22}|[0-9a-f]{64})$/;

function usableId(value) {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
}

function percent(used, cap) {
  if (!Number.isFinite(used) || !Number.isFinite(cap) || cap <= 0) return 0;
  return Math.min(100, Math.round((used / cap) * 100));
}

function countOf(value, fallback = 0) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Read the Registry's ids, then every account's own counters.
 *
 * One failing object does not sink the view: its row is kept, marked unavailable, so a gap is
 * visible rather than silently missing from the count.
 */
export async function collectSummary(env, generatedAt = Date.now(), { includeIds = false, page = 'all', usageDays = 30 } = {}) {
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
  const listed = await registry.fetch(new Request(`${REGISTRY_HOST}/admin-list`, { method: 'GET' }));
  if (!listed.ok) throw new Error(`registry answered ${listed.status}`);

  const { ids, count, max } = await listed.json();
  const accountIds = Array.isArray(ids) ? ids : [];
  const needAccounts = page === 'all' || page === 'accounts';
  const needInvites = page === 'all' || page === 'invites';
  const needUsage = page === 'all' || page === 'usage';
  const needAudit = page === 'all' || page === 'accounts';

  const accounts = !needAccounts ? [] : await Promise.all(
    accountIds.map(async (accountId) => {
      /* An id that is not a string in that shape is a row the page cannot act on and must not
         name. `TextEncoder.encode` coerces an object, an array, a null or a number into text, so
         the digest of one would pass for an account's fingerprint. The row is kept, so the gap
         stays visible in the count, and marked unavailable like an object that refused the read. */
      if (!usableId(accountId)) {
        return { fingerprint: null, available: false, status: 0, unusable: true };
      }

      const row = { fingerprint: await fingerprint(accountId, String(env.SESSION_SECRET ?? '')) };
      if (includeIds) row.id = accountId;

      try {
        const stub = env.VAULTS.get(env.VAULTS.idFromName(accountId));
        const response = await stub.fetch(new Request(`${VAULT_HOST}/admin-stats`, { method: 'GET' }));
        if (!response.ok) {
          return { ...row, available: false, status: response.status };
        }

        const stats = await response.json();
        return {
          ...row,
          available: true,
          via: stats.via ?? 'direct',
          units: stats.units,
          /* `ctChars` is the live blob; `storedChars` is what the object really holds (live plus any older copies a
             build used to keep). The size column shows what is allocated, because that is the figure the quota is
             about; the live figure stays beside it. */
          ctChars: stats.ctChars,
          storedChars: Number.isInteger(stats.storedChars) ? stats.storedChars : stats.ctChars,
          capChars: stats.capChars,
          /* The percentage is the quota's own arithmetic — the live blob against the cap — because that is the figure a
             save is refused on. What the object holds on disk is stated beside it. */
          usedPercent: percent(stats.ctChars, stats.capChars),
          vaultVersion: stats.vaultVersion,
          sessions: stats.sessions,
          disabled: stats.disabled ?? null,
          pausedAt: stats.pausedAt ?? null,
          /* The object exposes `createdAt` (written once, at creation) and `lastSeenAt`
             (moved on login and on every vault save); it has no sign-in-only timestamp, so
             `lastSeenAt` stands for the last sign-in. `updatedAt` is the fallback for a row
             that predates either field, and a row with neither stays null and renders as a
             dash. */
          firstSetupAt: stats.createdAt ?? stats.updatedAt ?? null,
          lastSignInAt: stats.lastSeenAt ?? stats.updatedAt ?? null,
          paidUntil: stats.paidUntil,
          updatedAt: stats.updatedAt,
          protocol: stats.protocol === 'v2' ? 'v2' : 'v1',
          blob: stats.blob === true,
          blobRetiredAt: countOf(stats.blobRetiredAt, 0) || null,
          rows: {
            count: countOf(stats.rows?.count),
            bytes: countOf(stats.rows?.bytes),
            head: countOf(stats.rows?.head)
          },
          places: {
            total: countOf(stats.places?.total, countOf(stats.sessions)),
            active: countOf(stats.places?.active),
            signedIn: countOf(stats.places?.signedIn, countOf(stats.sessions)),
            v1: countOf(stats.places?.v1),
            v2: countOf(stats.places?.v2)
          },
          traffic: {
            day: typeof stats.traffic?.day === 'string' ? stats.traffic.day : '',
            reads: countOf(stats.traffic?.reads),
            writes: countOf(stats.traffic?.writes),
            conflicts: countOf(stats.traffic?.conflicts),
            throttles: countOf(stats.traffic?.throttles)
          }
        };
      } catch {
        return { ...row, available: false, status: 0 };
      }
    })
  );

  const totals = accounts.reduce(
    (sum, row) => ({
      ctChars: sum.ctChars + (row.available ? row.ctChars : 0),
      storedChars: sum.storedChars + (row.available ? row.storedChars : 0),
      capChars: sum.capChars + (row.available ? row.capChars : 0),
      sessions: sum.sessions + (row.available ? row.sessions : 0),
      activePlaces: sum.activePlaces + (row.available ? row.places.active : 0),
      rows: sum.rows + (row.available ? row.rows.count : 0),
      rowBytes: sum.rowBytes + (row.available ? row.rows.bytes : 0),
      reads: sum.reads + (row.available ? row.traffic.reads : 0),
      writes: sum.writes + (row.available ? row.traffic.writes : 0),
      conflicts: sum.conflicts + (row.available ? row.traffic.conflicts : 0),
      throttles: sum.throttles + (row.available ? row.traffic.throttles : 0),
      v2: sum.v2 + (row.available && row.protocol === 'v2' ? 1 : 0),
      v1: sum.v1 + (row.available && row.protocol !== 'v2' ? 1 : 0),
      disabled: sum.disabled + (row.available && row.disabled ? 1 : 0)
    }),
    {
      ctChars: 0,
      storedChars: 0,
      capChars: 0,
      sessions: 0,
      activePlaces: 0,
      rows: 0,
      rowBytes: 0,
      reads: 0,
      writes: 0,
      conflicts: 0,
      throttles: 0,
      v2: 0,
      v1: 0,
      disabled: 0
    }
  );

  /* The lower bound the account objects can see. Unauthenticated traffic and the Worker's own
     static responses never reach an account object, so the page labels this as the account sum,
     not as Cloudflare's total. */
  const requestCount = totals.reads + totals.writes;
  const today = {
    requests: requestCount,
    reads: totals.reads,
    writes: totals.writes,
    conflicts: totals.conflicts,
    throttles: totals.throttles,
    allowance: 100_000,
    usedPercent: percent(requestCount, 100_000),
    alerts: []
  };
  if (today.usedPercent >= 90) today.alerts.push(90);
  else if (today.usedPercent >= 70) today.alerts.push(70);

  /* The codes and the cap live in the same Registry, so one more question answers both. */
  let invites = [];
  let settings = {};
  if (needInvites) {
    try {
      const codes = await registry.fetch(new Request(`${REGISTRY_HOST}/invites`, { method: 'GET' }));
      if (codes.ok) invites = (await codes.json()).invites ?? [];
      const saved = await registry.fetch(new Request(`${REGISTRY_HOST}/settings`, { method: 'GET' }));
      if (saved.ok) settings = await saved.json();
    } catch {
      /* The page still carries the accounts; a missing code list is a missing section, not a failed read. */
    }
  }

  let usage = { configured: false };
  if (needUsage) {
    try {
      if (env.USAGE) {
        const stub = env.USAGE.get(env.USAGE.idFromName('usage'));
        const answer = await stub.fetch(new Request(`${USAGE_HOST}/summary?days=${usageDays}`, { method: 'GET' }));
        if (answer.ok) usage = await answer.json();
      }
    } catch {
      /* Usage is optional. A missing or refused count never takes the accounts with it. */
    }
  }

  let audit = [];
  if (needAudit) {
    try {
      const answer = await registry.fetch(new Request(`${REGISTRY_HOST}/audit?limit=20`, { method: 'GET' }));
      if (answer.ok) audit = (await answer.json()).entries ?? [];
    } catch {
      /* The account table is still the page; an unreadable log is an empty section. */
    }
  }

  return {
    generatedAt,
    usage,
    audit,
    count: Number.isInteger(count) ? count : accountIds.length,
    max,
    configuredMax: settings.max ?? max ?? null,
    defaultCapChars: settings.defaultCapChars ?? null,
    actions: Boolean(env.VAULT_ADMIN_SECRET),
    invites,
    reachable: accounts.filter((row) => row.available).length,
    totals,
    today,
    accounts
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The one timestamp format on the page: `YYYY-MM-DD HH:MM`, in the operator's own zone.
 *
 * The page is rendered on the server, which knows nothing about the reader's zone, so one zone
 * is fixed here and named once in the summary line. A missing, zero or non-numeric value is an
 * em dash, never an empty cell.
 */
const DISPLAY_OFFSET_MS = 5.5 * 60 * 60 * 1000; // IST, the zone the operator reads in

export function formatTimestamp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const shifted = new Date(date.getTime() + DISPLAY_OFFSET_MS).toISOString();
  return `${shifted.slice(0, 10)} ${shifted.slice(11, 16)}`;
}

/** How the account was admitted: an invite code, a paid plan, or a server started for one machine. */
export function enrolled(via) {
  if (via === 'invite') return 'invite code';
  if (via === 'paid') return 'paid';
  if (via === 'local') return 'local server';
  return '—';
}

/** A short distance for a timestamp, e.g. `3 days ago`, measured against `now`. */
export function relativeHint(value, now = Date.now()) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';

  const minutes = Math.round((now - value) / 60_000);
  const span = Math.abs(minutes);
  if (span < 1) return 'just now';

  const [count, unit] =
    span < 60
      ? [span, 'minute']
      : span < 24 * 60
        ? [Math.round(span / 60), 'hour']
        : [Math.round(span / 1_440), 'day'];

  const text = `${count} ${unit}${count === 1 ? '' : 's'}`;
  return minutes < 0 ? `in ${text}` : `${text} ago`;
}

/**
 * The same distance in a table cell, where a column is narrow and the row has to stay one line:
 * `now`, `5m`, `3h`, `2d`. The exact timestamp is always beside it, so nothing is lost.
 */
export function tableHint(value, now = Date.now()) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';

  const seconds = Math.round((now - value) / 1_000);
  const span = Math.abs(seconds);
  if (span < 60) return seconds < 0 ? 'soon' : 'now';

  const [count, unit] =
    span < 3_600
      ? [Math.round(span / 60), 'm']
      : span < 86_400
        ? [Math.round(span / 3_600), 'h']
        : [Math.round(span / 86_400), 'd'];

  return seconds < 0 ? `in ${count}${unit}` : `${count}${unit} ago`;
}

/** An absolute timestamp with its relative hint, or a single dash when there is no value. */
function when(value, now) {
  const absolute = formatTimestamp(value);
  if (absolute === '—') return '—';
  const hint = relativeHint(value, now);
  return hint
    ? `${absolute} <span class="hint">${escapeHtml(hint)}</span>`
    : absolute;
}

function size(value) {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}

/** The same numbers as `/api/summary`, as a table. No script, no storage, no requests. */
export function renderPage(
  summary,
  { csrf = '', state = 'all', q = '', notice = '', operator = '', minted = [], page = 'accounts', sort = 'fingerprint', accountId = null, codes = 'all' } = {}
) {
  const now = Number.isFinite(summary.generatedAt) ? summary.generatedAt : Date.now();
  /* A summary built by hand, or by a build before the codes existed, still renders: no codes is a section that says
     so, not a page that fails. */
  const invites = Array.isArray(summary.invites) ? summary.invites : [];
  const configuredMax = summary.configuredMax ?? summary.max ?? '';
  const configuredDefault = summary.defaultCapChars ?? DEFAULT_CAP_CHARS;
  const allAccounts = Array.isArray(summary.accounts) ? summary.accounts : [];
  const usage = summary.usage ?? { configured: false };
  const totals = summary.totals ?? {};
  const today = summary.today ?? {
    requests: 0,
    reads: 0,
    writes: 0,
    conflicts: 0,
    throttles: 0,
    allowance: 100_000,
    usedPercent: 0,
    alerts: []
  };
  const pageKey = accountId ? 'account' : page === 'usage' || page === 'invites' ? page : 'accounts';
  const pageTitle = pageKey === 'usage'
    ? 'Usage · Bookmarks operator'
    : pageKey === 'invites'
      ? 'Invites & access · Bookmarks operator'
      : pageKey === 'account'
        ? 'Account · Bookmarks operator'
        : 'Accounts · Bookmarks operator';

  const wantedState = state === 'active' || state === 'disabled' ? state : 'all';
  const needle = String(q ?? '').trim().toLowerCase();
  const sortBy = ['size', 'last', 'created'].includes(sort) ? sort : 'fingerprint';
  const accounts = allAccounts.filter((row) => {
    const haystack = `${row.fingerprint ?? ''} ${row.id ?? ''}`.toLowerCase();
    if (needle && !haystack.includes(needle)) return false;
    if (wantedState === 'active') return row.available && !row.disabled;
    if (wantedState === 'disabled') return row.available && row.disabled;
    return true;
  }).sort((left, right) => {
    if (!left.available && right.available) return 1;
    if (left.available && !right.available) return -1;
    if (sortBy === 'size') return (right.ctChars ?? 0) - (left.ctChars ?? 0);
    if (sortBy === 'last') return (right.lastSignInAt ?? 0) - (left.lastSignInAt ?? 0);
    if (sortBy === 'created') return (right.firstSetupAt ?? 0) - (left.firstSetupAt ?? 0);
    return String(left.fingerprint ?? '').localeCompare(String(right.fingerprint ?? ''));
  });

  const liveCodes = invites.filter((invite) => invite.state === 'live').length;
  const codeState = ['live', 'used', 'expired'].includes(codes) ? codes : 'all';
  const codeCounts = {
    live: invites.filter((invite) => invite.state === 'live').length,
    used: invites.filter((invite) => invite.state === 'used').length,
    expired: invites.filter((invite) => invite.state === 'expired').length
  };
  const codeOrder = (invite) => (invite.state === 'live' ? 0 : invite.state === 'expired' ? 1 : 2);
  const visibleInvites = invites
    .filter((invite) => codeState === 'all' || invite.state === codeState)
    .sort((left, right) => codeOrder(left) - codeOrder(right)
      || (left.state === 'live'
        ? (left.expiresAt ?? 0) - (right.expiresAt ?? 0)
        : (right.createdAt ?? 0) - (left.createdAt ?? 0)));
  const codeField = codeState === 'all' ? '' : `<input type="hidden" name="codes" value="${escapeHtml(codeState)}" />`;
  const disabledCount = Number.isInteger(summary.totals?.disabled) ? summary.totals.disabled : 0;
  const canAct = summary.actions === true;
  const maxText = summary.max === null || summary.max === undefined ? '—' : summary.max;
  const unreachable = allAccounts.filter((row) => row.available !== true).length;
  const csrfInput = `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}" />`;
  /* An action that returns to this page should return to the same filter, not to the top of an
     unfiltered list. */
  const filterFields = `<input type="hidden" name="state" value="${escapeHtml(wantedState)}" /><input type="hidden" name="q" value="${escapeHtml(q)}" />${sort === 'fingerprint' ? '' : `<input type="hidden" name="sort" value="${escapeHtml(sort)}" />`}`;
  const freshCodes = Array.isArray(minted) ? minted.filter((code) => typeof code === 'string' && code !== '') : [];

  const cloudState = (row) => {
    const pausedAt = Number(row.pausedAt) || 0;
    const writtenAt = Number(row.updatedAt) || 0;
    if (pausedAt > 0) {
      return { label: 'paused', chip: 'soon', at: pausedAt, prefix: 'paused' };
    }
    if (writtenAt <= 0) {
      return { label: 'no copy', chip: 'unavailable', at: 0, prefix: 'no cloud write' };
    }
    if (now - writtenAt > 30 * 86_400_000) {
      return { label: 'idle', chip: 'expired', at: writtenAt, prefix: 'last write' };
    }
    return { label: 'active', chip: 'live', at: writtenAt, prefix: 'last write' };
  };

  const accountActions = (row) => {
    const fp = escapeHtml(row.fingerprint);
    const id = escapeHtml(row.id ?? '');
    const actions = [];
      if (row.id && canAct) {
        if (row.disabled) {
          actions.push(`<form method="post" action="/accounts/enable" class="inline">
            ${csrfInput}${filterFields}
            <input type="hidden" name="id" value="${id}" />
            <input type="hidden" name="fp" value="${fp}" />
            <button type="submit">Enable<span class="visually-hidden"> account ${fp}</span></button>
          </form>`);
        } else {
          actions.push(`<details class="action">
            <summary>Disable…<span class="visually-hidden"> account ${fp}</span></summary>
            <form method="post" action="/accounts/disable">
              ${csrfInput}${filterFields}
              <input type="hidden" name="id" value="${id}" />
              <input type="hidden" name="fp" value="${fp}" />
              <label for="reason-${fp}">Reason (optional)<span class="visually-hidden"> for disabling account ${fp}</span>
                <input id="reason-${fp}" name="reason" maxlength="200" autocomplete="off" placeholder="why" />
              </label>
              <p class="hint">Sync stops and the server copy is refused; their local copy still opens. Reversible.</p>
              <button type="submit">Disable account<span class="visually-hidden"> ${fp}</span></button>
            </form>
          </details>`);
        }
        actions.push(`<details class="action danger">
          <summary>End account…<span class="visually-hidden"> ${fp}</span></summary>
          <form method="post" action="/accounts/end">
            ${csrfInput}${filterFields}
            <input type="hidden" name="id" value="${id}" />
            <input type="hidden" name="fp" value="${fp}" />
            <label for="confirm-${fp}">Type DELETE to confirm<span class="visually-hidden"> ending account ${fp}</span>
              <input id="confirm-${fp}" name="confirm" autocomplete="off" placeholder="DELETE" />
            </label>
            <p class="hint">Deletes the server copy and frees the slot. Not reversible; their local copy survives.</p>
            <button type="submit" class="danger">End account<span class="visually-hidden"> ${fp}</span></button>
          </form>
        </details>`);
      }
    return actions;
  };

  const detailHref = (id) => {
    const params = new URLSearchParams({ state: wantedState });
    if (q !== '') params.set('q', q);
    if (sortBy !== 'fingerprint') params.set('sort', sortBy);
    return `/accounts/${encodeURIComponent(id)}?${params.toString()}`;
  };

  const rows = accounts
    .map((row) => {
      if (!row.available) {
        /* A card, not a table cell: the reason sits under the fingerprint where it can be read without dragging a
           table sideways. The end action stays wherever the id is a real account id, because a slot nobody can free is
           a seat nobody can use. */
        const why = row.unusable
          ? 'This id is not an account id'
          : `This account's object refused the read${row.status ? ` (HTTP ${escapeHtml(row.status)})` : ''}`;
        const endAction =
          canAct && row.id
            ? `<details class="action danger">
          <summary>End account…<span class="visually-hidden"> ${escapeHtml(String(row.fingerprint ?? ''))}</span></summary>
          <form method="post" action="/accounts/end">
            ${csrfInput}${filterFields}
            <input type="hidden" name="id" value="${escapeHtml(row.id)}" />
            <input type="hidden" name="fp" value="${escapeHtml(String(row.fingerprint ?? ''))}" />
            <label for="confirm-${escapeHtml(String(row.fingerprint ?? 'x'))}">Type DELETE to confirm
              <input id="confirm-${escapeHtml(String(row.fingerprint ?? 'x'))}" name="confirm" autocomplete="off" placeholder="DELETE" />
            </label>
            <button type="submit" class="danger">End account</button>
          </form>
        </details>`
            : '';
        return `<tr class="is-unavailable">
        <th scope="row"><code>${row.fingerprint ? escapeHtml(row.fingerprint) : '—'}</code><span class="sub">unavailable</span></th>
        <td colspan="9" data-label="Status">${why}. Its counters are left out of the totals; the Registry still holds its slot.
          ${endAction ? `<div class="actions">${endAction}</div>` : ''}</td>
      </tr>`;
      }

      const status = row.disabled ? 'disabled' : 'active';
      const detail = row.disabled
        ? `${formatTimestamp(row.disabled.at)}${row.disabled.reason ? ` · ${escapeHtml(row.disabled.reason)}` : ''}`
        : '';
      const fp = escapeHtml(row.fingerprint);
      const id = escapeHtml(row.id ?? '');
      const actions = accountActions(row);
      /* A summary built by hand, or by a build before these counters existed, still renders. */
      const protocol = row.protocol === 'v2' ? 'v2' : 'v1';
      const places = row.places ?? {
        total: row.sessions ?? 0,
        active: 0,
        signedIn: row.sessions ?? 0,
        v1: protocol === 'v1' ? row.sessions ?? 0 : 0,
        v2: protocol === 'v2' ? row.sessions ?? 0 : 0
      };
      const rowsInfo = row.rows ?? { count: 0, bytes: 0, head: 0 };
      const traffic = row.traffic ?? { reads: 0, writes: 0, conflicts: 0, throttles: 0 };
      const blob = row.blob === true;
      const blobRetiredAt = Number.isInteger(row.blobRetiredAt) ? row.blobRetiredAt : null;

      return `<tr>
        <th scope="row"><code>${fp}</code><span class="sub account-id">${id}</span>${row.id ? `<a class="sub detail-link" href="${detailHref(row.id)}">Details</a>` : ''}</th>
        <td data-label="State"><span class="chip ${status}">${status}</span>${detail ? `<span class="sub">${detail}</span>` : ''}</td>
        <td data-label="Protocol"><span class="chip ${protocol === 'v2' ? 'live' : 'used'}">${protocol}</span></td>
        <td data-label="Places"><span>${places.active} active · ${places.signedIn} in</span><span class="sub">v1 ${places.v1} · v2 ${places.v2}</span></td>
        <td data-label="Rows"><span>${rowsInfo.count}</span><span class="sub">${size(rowsInfo.bytes)} chars</span></td>
        <td data-label="Size">
          <span class="size-line"><strong>${escapeHtml(row.usedPercent)}%</strong><span class="size-ratio"> · ${size(row.ctChars)} / ${size(row.capChars)}</span></span>
          <span class="meter" aria-hidden="true" style="--used: ${Math.max(0, Math.min(100, Number(row.usedPercent) || 0))}%"><span></span></span>
          <span class="sub">${size(row.storedChars)} allocated</span>
        </td>
        <td data-label="Today"><span>${traffic.reads} r · ${traffic.writes} w</span><span class="sub">409 ${traffic.conflicts} · 429 ${traffic.throttles}</span></td>
        <td data-label="Cloud">${(() => {
          const cloud = cloudState(row);
          return `<span class="chip ${cloud.chip}">${cloud.label}</span>${cloud.at > 0 ? `<span class="sub">${cloud.prefix} ${tableHint(cloud.at, now)}</span>` : ''}<span class="sub">${blob ? (blobRetiredAt ? 'blob after rollback' : 'blob kept') : 'blob retired'}</span>`;
        })()}</td>
        <td data-label="Last sign-in">${formatTimestamp(row.lastSignInAt)}${row.lastSignInAt > 0 ? `<span class="sub">${tableHint(row.lastSignInAt, now)}</span>` : ''}</td>
        <td class="actions" data-label="Actions"><div class="actions">${canAct ? actions.join('') : '<span class="sub">Not configured</span>'}</div></td>
      </tr>`;
    })
    .join('\n');

  /* Two empty states, because they ask for different things: a server with no accounts is a
     state, a filter with no match is a dead end with a way out. */
  const emptyState =
    allAccounts.length === 0
      ? '<p class="empty-state">No accounts are enrolled yet: nothing has synced to this server.</p>'
      : `<p class="empty-state">No account matches this filter: ${accounts.length} shown of ${allAccounts.length}. <a href="/accounts">Clear the filter</a> to see all ${allAccounts.length}.</p>`;

  const selected = accountId
    ? allAccounts.find((row) => row.id === accountId || row.fingerprint === accountId) ?? null
    : null;
  const backHref = (() => {
    const params = new URLSearchParams({ state: wantedState });
    if (q !== '') params.set('q', q);
    if (sortBy !== 'fingerprint') params.set('sort', sortBy);
    return `/accounts?${params.toString()}`;
  })();
  const detailBlock = pageKey !== 'account'
    ? ''
    : !selected
      ? `<section id="account-detail" class="block" tabindex="-1"><h2>Account not found</h2><p class="empty-state">No account matches that id. <a href="${backHref}">Back to accounts</a>.</p></section>`
      : (() => {
        const status = selected.disabled ? 'disabled' : 'active';
        const fp = escapeHtml(selected.fingerprint ?? '—');
        const id = escapeHtml(selected.id ?? '');
        const reason = selected.disabled?.reason ? escapeHtml(selected.disabled.reason) : '';
        return `<section id="account-detail" class="block" tabindex="-1">
<p><a class="sub" href="${backHref}">← Back to accounts</a></p>
<h2>Account <code>${fp}</code> <span class="chip ${status}">${status}</span></h2>
<div class="detail-grid">
  <div class="wide"><span>Account id</span><code class="account-id">${id}</code></div>
  <div><span>Size</span><strong>${size(selected.ctChars)} / ${size(selected.capChars)} (${escapeHtml(selected.usedPercent ?? 0)}%)</strong><span class="meter" aria-hidden="true" style="--used: ${Math.max(0, Math.min(100, Number(selected.usedPercent) || 0))}%"><span></span></span><small>${size(selected.storedChars)} allocated</small></div>
  <div><span>Cloud copy</span><strong>${cloudState(selected).label}</strong><small>${cloudState(selected).at > 0 ? `${cloudState(selected).prefix} ${formatTimestamp(cloudState(selected).at)} · ${relativeHint(cloudState(selected).at, now)}` : 'no cloud write recorded'}</small></div>
  <div><span>Protocol</span><strong>${escapeHtml(selected.protocol ?? 'v1')}</strong><small>${selected.blob ? (selected.blobRetiredAt ? 'blob kept after rollback' : 'v1 blob kept') : 'v1 blob retired'}</small></div>
  <div><span>Places</span><strong>${escapeHtml(selected.places?.active ?? 0)} active · ${escapeHtml(selected.places?.signedIn ?? selected.sessions ?? 0)} signed in</strong><small>v1 ${escapeHtml(selected.places?.v1 ?? 0)} · v2 ${escapeHtml(selected.places?.v2 ?? 0)}</small></div>
  <div><span>Rows</span><strong>${escapeHtml(selected.rows?.count ?? 0)}</strong><small>${size(selected.rows?.bytes ?? 0)} chars · head ${escapeHtml(selected.rows?.head ?? 0)}</small></div>
  <div><span>Today</span><strong>${escapeHtml(selected.traffic?.reads ?? 0)} reads · ${escapeHtml(selected.traffic?.writes ?? 0)} writes</strong><small>409 ${escapeHtml(selected.traffic?.conflicts ?? 0)} · 429 ${escapeHtml(selected.traffic?.throttles ?? 0)}</small></div>
  <div><span>Admitted</span><strong>${escapeHtml(enrolled(selected.via))}</strong></div>
  <div><span>First setup</span><strong>${when(selected.firstSetupAt, now)}</strong></div>
  <div><span>Last sign-in</span><strong>${when(selected.lastSignInAt, now)}</strong></div>
  <div><span>Vault version</span><strong>${escapeHtml(selected.vaultVersion ?? '—')}</strong></div>
  ${reason ? `<div class="wide"><span>Disabled reason</span><strong>${reason}</strong></div>` : ''}
</div>
${canAct ? `<form method="post" action="/accounts/cap" class="form-row" aria-label="Set this account's cloud copy limit">
  ${csrfInput}${filterFields}
  <input type="hidden" name="id" value="${id}" />
  <input type="hidden" name="fp" value="${fp}" />
  <label for="account-cap"><span class="field-label">Cloud copy limit</span>
    <span class="field-control"><input id="account-cap" name="capChars" type="number" min="${MIN_CAP_CHARS}" max="${MAX_CAP_CHARS}" step="1" value="${escapeHtml(selected.capChars ?? configuredDefault)}" /> <span class="unit">characters</span></span>
  </label>
  <button type="submit">Save limit</button>
  <span class="hint">Takes effect on the next write without deleting anything. A smaller limit than the copy already holds refuses new writes until it is raised or space is freed.</span>
</form>
<div class="actions detail-actions">${accountActions(selected).join('')}</div>` : '<p class="hint">Operator actions are not configured.</p>'}
</section>`;
      })();

  const rowsBlock = `<p class="table-note">${accounts.length} shown of ${allAccounts.length} accounts · ${summary.count} of ${escapeHtml(maxText)} slots used</p>
<div class="scroll-region" role="region" aria-label="Accounts table" tabindex="0">
<table class="accounts-table">
<caption>Accounts on this server</caption>
<thead><tr>
  <th scope="col">Account</th><th scope="col">State</th><th scope="col">Protocol</th><th scope="col">Places</th>
  <th scope="col">Rows</th><th scope="col">Size</th><th scope="col">Today</th><th scope="col">Cloud</th>
  <th scope="col">Last sign-in</th><th scope="col">Actions</th>
</tr></thead>
<tbody>
${rows}
</tbody>
</table>
</div>
`;

  const auditLabels = {
    end_account: 'Ended an account',
    enable_account: 'Enabled an account',
    disable_account: 'Disabled an account',
    mint_invites: 'Minted invite codes',
    revoke_invite: 'Revoked an invite code',
    set_cap: 'Changed the account cap',
    set_account_cap: 'Changed one account\'s cloud limit'
  };
  const auditEntries = pageKey === 'accounts' && Array.isArray(summary.audit) ? summary.audit : [];
  const auditBlock = pageKey !== 'accounts'
    ? ''
    : `<section id="audit" class="block" tabindex="-1">
<h2>Recent operator actions <span class="sub">last 20</span></h2>
${auditEntries.length === 0
  ? '<p class="empty-state">No operator actions have been recorded yet.</p>'
  : `<ol class="audit-list">
${auditEntries.map((entry) => {
  const at = Number(entry.at) || 0;
  const action = String(entry.action ?? '');
  const detail = String(entry.detail ?? '').trim();
  return `<li>
  <span class="audit-when"><time${at > 0 ? ` datetime="${new Date(at).toISOString()}"` : ''}>${escapeHtml(formatTimestamp(at))}</time><small>${escapeHtml(relativeHint(at, now))}</small></span>
  <span class="audit-what">${escapeHtml(auditLabels[action] || action || 'Action')}${detail ? `<span class="audit-detail"> · ${escapeHtml(detail)}</span>` : ''}</span>
  <code>${escapeHtml(String(entry.target ?? '') || '—')}</code>
  <span class="audit-by">${escapeHtml(String(entry.by ?? '') || 'unknown operator')}</span>
</li>`;
}).join('\n')}
</ol>`}
<p class="hint">Actions are written after the change succeeds. A failed audit write is not allowed to fail the action.</p>
</section>`;

  const usageList = (items, empty = 'None yet') => {
    if (!Array.isArray(items) || items.length === 0) return `<p class="hint">${empty}</p>`;
    return `<ul class="usage-list">${items
      .map((item) => `<li><span>${escapeHtml(String(item.label))}</span><strong>${escapeHtml(String(item.value))}</strong></li>`)
      .join('')}</ul>`;
  };

  const usageBars = (items, total, empty = 'None yet') => {
    if (!Array.isArray(items) || items.length === 0) return `<p class="hint">${empty}</p>`;
    const denominator = Math.max(1, Number(total) || 0);
    return `<ul class="bar-list">${items
      .map((item) => {
        const value = Number(item.value) || 0;
        const width = Math.max(2, Math.round((value / denominator) * 100));
        return `<li><span class="bar-label">${escapeHtml(String(item.label))}</span>
<span class="bar-track" aria-hidden="true"><span class="bar-fill" style="--w: ${width}%"></span></span>
<strong>${escapeHtml(String(item.value))}</strong></li>`;
      })
      .join('')}</ul>`;
  };

  const usageBlock = (() => {
    if (!usage.configured) {
      return `<section id="usage" class="block" tabindex="-1">
<h2>Usage</h2>
<p class="empty-state">Usage data is not configured yet: set <code>USAGE_SECRET</code> on <code>bookmarks</code> and deploy the Usage object.</p>
</section>`;
    }
    const totals = usage.totals ?? {};
    if (!Number.isInteger(totals.vaults) || totals.vaults === 0) {
      return `<section id="usage" class="block" tabindex="-1">
<h2>Usage</h2>
<p class="empty-state">No opted-in vaults have reported yet. New and existing vaults are asked once, and can change the choice in Settings.</p>
</section>`;
    }
    const range = [7, 30, 90].includes(Number(usage.range)) ? Number(usage.range) : 30;
    const rangeTabs = `<div class="range-row">
<nav class="range-tabs" aria-label="Usage period">
  ${[7, 30, 90].map((days) => `<a href="/usage?days=${days}"${days === range ? ' aria-current="page"' : ''}>${days}d</a>`).join('')}
</nav>
<a class="export" href="/usage.csv?days=${range}">Download CSV</a>
</div>`;
    const formats = (usage.formats ?? []).map((row) => ({ label: row.format, value: row.vaults }));
    const apps = (usage.apps ?? []).map((row) => ({ label: row.app, value: row.vaults }));
    const platforms = (usage.platforms ?? []).map((row) => ({ label: row.platform, value: row.vaults }));
    const tiers = (usage.tiers ?? []).map((row) => ({ label: row.tier, value: row.vaults }));
    const buckets = (usage.buckets ?? []).map((row) => ({ label: row.bucket, value: row.vaults }));
    const exactBuckets = (usage.exactBuckets ?? []).map((row) => ({ label: row.bucket, value: row.vaults }));
    const countries = (usage.countries ?? []).map((row) => ({ label: row.country, value: row.opens }));
    const countryOpens = countries.reduce((sum, row) => sum + (Number(row.value) || 0), 0);
    const sync = usage.sync ?? { on: 0, off: 0 };
    /* The object only returns days that had an event. A chart of those days alone stretches one
       sighting across the whole width, so fill the quiet days with zeroes and draw the period. */
    const seen = new Map((Array.isArray(usage.daily) ? usage.daily : []).map((row) => [row.day, row]));
    const daily = [];
    const at = new Date(now);
    at.setUTCHours(0, 0, 0, 0);
    for (let back = range - 1; back >= 0; back -= 1) {
      const day = new Date(at.getTime() - back * 86_400_000).toISOString().slice(0, 10);
      const row = seen.get(day);
      daily.push({ day, opened: Number(row?.opened) || 0, created: Number(row?.created) || 0, deleted: Number(row?.deleted) || 0 });
    }
    const opens = daily.reduce((sum, row) => sum + row.opened, 0);
    const peak = Math.max(1, ...daily.map((row) => row.opened));
    const exact = Number.isInteger(totals.exactVaults) && totals.exactVaults > 0
      ? `<p class="hint">${escapeHtml(totals.exactVaults)} of those also shared an exact count: ${escapeHtml(totals.exactBookmarks)} bookmarks in total.</p>`
      : '';
    const busiest = daily.reduce((best, row) => (row.opened > best.opened ? row : best), daily[0]);
    const dayChart = opens === 0
      ? '<p class="hint">No opens in this period.</p>'
      : `<div class="day-chart" role="img" aria-label="Opened vaults by day, last ${range} days: ${opens} opens in total, busiest ${escapeHtml(busiest.day)} with ${busiest.opened}">
  ${daily.map((row) => {
    const height = row.opened === 0 ? 0 : Math.max(4, Math.round((row.opened / peak) * 100));
    return `<span class="day-bar${row.opened === 0 ? ' is-empty' : ''}" style="--h: ${height}%" title="${escapeHtml(row.day)}: ${escapeHtml(row.opened)} opens"></span>`;
  }).join('')}
</div>
<div class="day-labels"><span>${escapeHtml(daily[0]?.day ?? '')}</span><span>${escapeHtml(daily.at(-1)?.day ?? '')}</span></div>
<p class="chart-note"><strong>${opens}</strong> opens · busiest day ${escapeHtml(busiest.day)} (${busiest.opened})</p>`;
    return `<section id="usage" class="block" tabindex="-1">
<h2>Usage <span class="sub">opted-in sample</span></h2>
${rangeTabs}
${exact}
<div class="usage-grid">
  <div class="usage-card wide"><h3>Opened · ${range}d</h3>${dayChart}</div>
  <div class="usage-card"><h3>Consent level</h3>${usageBars(tiers, totals.vaults)}<p class="hint">Private and T1 only are not reported; those vaults send no event.</p></div>
  <div class="usage-card"><h3>Format</h3>${usageBars(formats, totals.vaults)}</div>
  <div class="usage-card"><h3>Sync</h3>${usageBars([{ label: 'on', value: sync.on }, { label: 'local only', value: sync.off }], totals.vaults)}</div>
  <div class="usage-card"><h3>Bookmarks</h3>${usageBars(buckets, totals.vaults)}</div>
  ${exactBuckets.length > 0 ? `<div class="usage-card"><h3>Exact counts</h3>${usageBars(exactBuckets, totals.exactVaults)}</div>` : ''}
  <div class="usage-card"><h3>Platform</h3>${usageBars(platforms, totals.vaults)}</div>
  <div class="usage-card"><h3>App versions</h3>${usageBars(apps, totals.vaults)}</div>
  <div class="usage-card"><h3>Countries · ${range}d</h3>${usageBars(countries, countryOpens)}</div>
</div>
<p class="hint">“Reporting vaults” means installations that opted in and opened online. Offline, cleared or opted-out vaults are not counted. Countries count opens in the selected period, not unique vaults.</p>
</section>`;
  })();

  const usageTotals = usage.totals ?? {};
  const kpis = pageKey === 'usage'
    ? `<div class="kpis" aria-label="Usage summary">
  <span class="kpi"><strong>${escapeHtml(usageTotals.vaults ?? 0)}</strong> reporting vaults</span>
  <span class="kpi"><strong>${escapeHtml(usageTotals.active1 ?? 0)}</strong> active 1d</span>
  <span class="kpi"><strong>${escapeHtml(usageTotals.active7 ?? 0)}</strong> active 7d</span>
  <span class="kpi"><strong>${escapeHtml(usageTotals.active30 ?? 0)}</strong> active 30d</span>
  <span class="kpi"><strong>${escapeHtml(usageTotals.new7 ?? 0)}</strong> new 7d</span>
  <span class="kpi"><strong>${escapeHtml(usageTotals.new30 ?? 0)}</strong> new 30d</span>
</div>`
    : pageKey === 'invites'
      ? `<div class="kpis" aria-label="Access summary">
  <span class="kpi"><strong>${summary.count}</strong> / ${escapeHtml(maxText)} slots used</span>
  <span class="kpi"><strong>${liveCodes}</strong> live codes</span>
  <span class="kpi"><strong>${escapeHtml(configuredMax)}</strong> configured cap</span>
</div>`
      : `<div class="kpis" aria-label="Accounts summary">
  <span class="kpi"><strong>${summary.count}</strong> / ${escapeHtml(maxText)} accounts</span>
  <span class="kpi"><strong>${disabledCount}</strong> disabled</span>
  <span class="kpi"><strong>${escapeHtml(totals.v2 ?? 0)}</strong> on v2</span>
  <span class="kpi"><strong>${escapeHtml(totals.sessions)}</strong> places</span>
  <span class="kpi"><strong>${escapeHtml(totals.rows ?? 0)}</strong> rows</span>
  <span class="kpi"><strong>${escapeHtml(today.requests)}</strong> requests today</span>
  <span class="kpi">${size(totals.storedChars)} allocated / ${size(totals.capChars)}</span>
</div>`;

  const pageNav = `<nav class="page-nav" aria-label="Operator pages">
  <a href="/accounts"${pageKey === 'accounts' || pageKey === 'account' ? ' aria-current="page"' : ''}>Accounts</a>
  <a href="/usage"${pageKey === 'usage' ? ' aria-current="page"' : ''}>Usage</a>
  <a href="/invites"${pageKey === 'invites' ? ' aria-current="page"' : ''}>Invites &amp; access</a>
</nav>`;

  const inviteRows = visibleInvites
    .map((invite) => {
      const expiring = invite.state === 'live'
        && Number.isFinite(Number(invite.expiresAt))
        && Number(invite.expiresAt) > now
        && Number(invite.expiresAt) - now < 86_400_000;
      const chipState = expiring ? 'soon' : invite.state;
      const chipText = expiring ? 'expiring' : invite.state;
      return `<tr>
  <th scope="row"><code>${escapeHtml(invite.id)}</code></th>
  <td data-label="State"><span class="chip ${escapeHtml(chipState)}">${escapeHtml(chipText)}</span></td>
  <td data-label="Made">${when(invite.createdAt, now)}</td>
  <td data-label="Expires">${when(invite.expiresAt, now)}</td>
  <td class="actions" data-label="Actions">${
    invite.state === 'live'
      ? `<form method="post" action="/invites/revoke" class="inline">${csrfInput}${filterFields}${codeField}<input type="hidden" name="id" value="${escapeHtml(invite.id)}" /><button type="submit" class="revoke">Revoke<span class="visually-hidden"> code ${escapeHtml(invite.id)}</span></button></form>`
      : '<span class="sub">—</span>'
  }</td>
</tr>`;
    })
    .join('\n');

  const codeTabs = `<nav class="range-tabs" aria-label="Invite code state">
  ${[
    ['all', 'All', invites.length],
    ['live', 'Live', codeCounts.live],
    ['used', 'Used', codeCounts.used],
    ['expired', 'Expired', codeCounts.expired]
  ].map(([value, label, count]) => `<a href="${value === 'all' ? '/invites' : `/invites?codes=${value}`}"${value === codeState ? ' aria-current="page"' : ''}>${label} ${count}</a>`).join('')}
</nav>`;

  const codesBlock =
    invites.length === 0
      ? '<p class="empty-state">No codes have been made. Generate one above before inviting anyone.</p>'
      : visibleInvites.length === 0
        ? `${codeTabs}
<p class="empty-state">No ${escapeHtml(codeState)} codes right now. <a href="/invites">Show all ${invites.length}</a>.</p>`
        : `${codeTabs}
<p class="table-note">${codeState === 'all' ? '' : `${visibleInvites.length} shown of `}${invites.length} made · ${liveCodes} live · expired and spent codes are kept as a record</p>

<div class="scroll-region" role="region" aria-label="Invite codes table" tabindex="0">
<table>
<caption>Invite codes</caption>
<thead>
<tr><th scope="col">Code</th><th scope="col">State</th><th scope="col">Made</th><th scope="col">Expires</th><th scope="col">Actions</th></tr>
</thead>
<tbody>
${inviteRows}
</tbody>
</table>
</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(pageTitle)}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0a0e13; --panel: #10151c; --panel-2: #0c1117; --line: #222a33; --line-strong: #303a46;
    --text: #e6edf3; --muted: #8b949e; --accent: #58a6ff; --accent-soft: rgba(88, 166, 255, 0.14);
    --ok: #3fb950; --warn: #d29922; --bad: #f85149; --radius: 0.7rem;
    --btn-fg: #cfe8ff; --btn-danger-fg: #ffd7d3;
  }
  @media (prefers-color-scheme: light) {
    :root {
      color-scheme: light;
      --bg: #f6f8fa; --panel: #ffffff; --panel-2: #eef1f5; --line: #e2e7ee; --line-strong: #cfd6e0;
      --text: #1a2029; --muted: #5b6674; --accent: #0b62d6; --accent-soft: rgba(11, 98, 214, 0.12);
      --ok: #1a7f37; --warn: #8a6100; --bad: #cf222e;
      --btn-fg: #0b4fae; --btn-danger-fg: #b01a25;
    }
    input::placeholder { color: #646e7b; }
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; scrollbar-width: thin;
         scrollbar-color: var(--line-strong) transparent; }
  ::selection { background: color-mix(in srgb, var(--accent) 30%, transparent); color: var(--text); }
  body { margin: 0; background: var(--bg); color: var(--text);
         font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
         overflow-wrap: break-word; }
  a { color: var(--accent); text-underline-offset: 2px; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  a:focus-visible { text-decoration-thickness: 2px; text-underline-offset: 3px; }
  .scroll-region:focus-visible { outline-offset: -2px; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
                     overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  .skip { position: absolute; left: -999rem; top: 0; padding: 0.5rem 0.8rem;
          background: var(--panel); border: 1px solid var(--accent); border-radius: 0.4rem; }
  .skip:focus { left: 0.75rem; top: 0.75rem; z-index: 20; }

  /* ---- the shell ------------------------------------------------------------------------ */
  .top { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; justify-content: space-between;
         gap: 0.85rem; flex-wrap: wrap; padding: 0.65rem 0 0.55rem;
         background: color-mix(in srgb, var(--panel) 88%, transparent);
         backdrop-filter: blur(14px) saturate(130%);
         border-bottom: 1px solid var(--line-strong);
         box-shadow: 0 14px 30px -24px color-mix(in srgb, var(--bg) 90%, transparent); }
  .brand { display: flex; align-items: flex-start; gap: 0.7rem; min-width: 0; }
  .brand > div { min-width: 0; }
  .mark { display: grid; place-items: center; margin-top: 0.15rem; inline-size: 2.2rem; block-size: 2.2rem;
          border-radius: 0.65rem; border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--line));
          background: linear-gradient(145deg, var(--accent-soft),
                      color-mix(in srgb, var(--panel) 70%, var(--accent)));
          color: var(--accent); box-shadow: inset 0 1px 0 color-mix(in srgb, var(--accent) 28%, transparent);
          font-weight: 700; font-size: 1.05rem; }
  .top h1 { font-size: 1.22rem; margin: 0; letter-spacing: -0.02em; }
  .top p { margin: 0.1rem 0 0; color: var(--muted); font-size: 0.8rem; }
  .who { display: inline-flex; align-items: center; gap: 0.3rem; white-space: nowrap;
         padding: 0.28rem 0.62rem; border: 1px solid var(--line); border-radius: 999px;
         background: var(--panel-2); color: var(--muted); font-size: 0.8rem; }
  .nowrap { white-space: nowrap; }
  .who strong { color: var(--text); font-weight: 600; }
  main { max-width: 82rem; margin: 0 auto; padding: 0 1.25rem 4rem; }

  .banner { margin: 0.6rem 0; padding: 0.65rem 0.85rem; border: 1px solid var(--line);
            border-left: 3px solid var(--accent); border-radius: 0.45rem;
            background: var(--panel-2); font-size: 0.88rem; color: var(--muted); }
  .banner.warn { border-left-color: var(--warn); }
  .banner.ok { border-left-color: var(--ok); }
  .banner strong { color: var(--text); }
  .notice { margin: 0.75rem 0; padding: 0.65rem 0.85rem; border: 1px solid var(--line);
            border-left: 3px solid var(--ok); border-radius: 0.45rem;
            background: var(--panel-2); font-size: 0.9rem; scroll-margin-top: 3.5rem; }

  /* ---- sections ------------------------------------------------------------------------- */
  .block { margin-top: 1.1rem; }
  section { scroll-margin-top: 4.5rem; padding: 1.15rem 1.2rem; margin-top: 1.1rem;
            border: 1px solid var(--line); border-radius: calc(var(--radius) + 0.2rem);
            background: linear-gradient(var(--panel), var(--panel-2)); }
  h2 { font-size: 1.02rem; font-weight: 600; letter-spacing: -0.01em; color: var(--text);
       margin: 0 0 0.9rem; padding: 0; border: 0; }
  .empty-state { margin: 0; padding: 1.1rem 1rem; border: 1px dashed var(--line-strong);
                 border-radius: var(--radius); background: var(--panel); color: var(--muted);
                 font-size: 0.9rem; }

  /* ---- filters and forms ---------------------------------------------------------------- */
  .filters { display: flex; gap: 1rem; align-items: end; flex-wrap: wrap; margin: 1rem 0; }
  .filters label { display: grid; gap: 0.3rem; font-size: 0.72rem; letter-spacing: 0.02em; color: var(--muted);
                   text-transform: uppercase; letter-spacing: 0.07em; }
  .filters a { color: var(--muted); font-size: 0.82rem; padding: 0.5rem 0.25rem; }
  .filters .hint { padding-bottom: 0.45rem; }
  form { margin: 0; }
  /* A form is a small grid of fields, one button, and a note that belongs under the whole row: fields line up, the
     note never fights the button for a line. */
  form.stack { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 16rem));
               justify-content: start; gap: 0.85rem 1rem; align-items: end; max-width: 52rem; }
  form.stack label { display: grid; gap: 0.3rem; font-size: 0.72rem; color: var(--muted);
                     text-transform: uppercase; letter-spacing: 0.07em; }
  form.stack button { justify-self: start; }
  form.stack input, form.stack select, .filters input, .filters select { max-width: 18rem; }
  input, select, button { padding: 0.45rem 0.6rem; border: 1px solid var(--line-strong);
                          border-radius: 0.45rem; background: var(--bg); color: inherit;
                          font: inherit; max-width: 100%; }
  input, select { width: 100%; }
  input[type=number] { width: 8rem; }
  input::placeholder { color: #6b7480; }
  button { cursor: pointer; border-color: color-mix(in srgb, var(--accent) 55%, var(--line));
           color: var(--btn-fg); background: var(--accent-soft); font-weight: 600; font-size: 0.86rem; }
  button:hover { background: color-mix(in srgb, var(--accent) 24%, transparent); }
  button.danger { border-color: color-mix(in srgb, var(--bad) 68%, var(--line));
                  color: var(--btn-danger-fg); background: color-mix(in srgb, var(--bad) 12%, transparent); }
  button.danger:hover { background: rgba(248, 81, 73, 0.24); border-color: var(--bad); }
  button.danger:focus-visible { outline-color: var(--bad); }
  button:disabled, button[aria-disabled="true"] { opacity: 0.55; cursor: not-allowed;
                  border-color: var(--line); background: var(--panel-2); color: var(--muted); }
  button:disabled:hover, button[aria-disabled="true"]:hover { background: var(--panel-2); }
  /* A link that stands in for a button: a real secondary action beside the filters, not an
     underlined piece of text. */
  .button { display: inline-flex; align-items: center; justify-content: center; gap: 0.35rem;
            min-block-size: 2.15rem; padding: 0.35rem 0.8rem; border: 1px solid var(--line-strong);
            border-radius: 0.45rem; background: var(--panel-2); color: var(--text);
            font-size: 0.82rem; font-weight: 600; line-height: 1.2; text-decoration: none;
            white-space: nowrap; cursor: pointer;
            transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease; }
  .button:hover { border-color: var(--accent); background: var(--panel); color: var(--text); }
  .button-quiet { border-color: var(--line); background: transparent; color: var(--muted); font-weight: 500; }
  .button-quiet:hover { border-color: var(--line-strong); background: var(--panel-2); color: var(--text); }
  span.hint, p.hint { color: var(--muted); font-size: 0.78rem; }
  p.hint { margin: 0; }
  /* A hint belongs to the row above it, not to the field beside it. */
  form.stack { margin-bottom: 0.9rem; }
  form.stack .hint, form.stack p.hint { grid-column: 1 / -1; }
  /* A row of fields reads as a sentence: the words sit beside their input, the button shares
     their baseline, and the note takes a line of its own under the row. */
  .form-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.6rem 1rem;
              max-width: 100%; }
  .form-row label { display: inline-flex; flex-wrap: wrap; align-items: baseline;
                    gap: 0.3rem 0.4rem; font-size: 0.86rem; color: var(--text); }
  .form-row .field-label { white-space: nowrap; }
  .form-row .field-control { display: inline-flex; align-items: baseline; gap: 0.4rem; }
  .form-row label .unit { color: var(--muted); white-space: nowrap; }
  .form-row button { align-self: baseline; }
  .form-row .hint { flex: 1 1 100%; }
  .form-row input[type=number] { width: 6.5rem; }
  td .hint { display: block; font-size: 0.72rem; margin-top: 0.1rem; }

  /* ---- tables --------------------------------------------------------------------------- */
  .table-note { margin: 0 0 0.45rem; color: var(--muted); font-size: 0.8rem; }
  /* overflow-x: auto alone still let a wide table widen the document (a horizontal page scrollbar at 1200 beside a
     table that scrolled correctly inside its box); contain: paint makes the box a real boundary. */
  .scroll-region { overflow-x: auto; max-width: 100%; border: 1px solid var(--line);
                   border-radius: var(--radius); background: var(--panel); contain: paint; }
  table { width: 100%; min-width: 56rem; border-collapse: collapse;
          font-variant-numeric: tabular-nums; }
  .codes table { min-width: 40rem; }
  caption { text-align: left; padding: 0.7rem 0.8rem 0.2rem; color: var(--muted); font-size: 0.74rem;
            text-transform: uppercase; letter-spacing: 0.08em; }
  th, td { text-align: left; padding: 0.58rem 0.8rem; border-bottom: 1px solid var(--line);
           vertical-align: top; }
  tbody tr > * { transition: background-color 0.12s ease; }
  tbody tr:last-child > * { border-bottom: 0; }
  tbody tr:hover > *, tbody tr:focus-within > * {
    background: color-mix(in srgb, var(--accent) 5%, transparent); }
  thead th { position: sticky; top: 0; z-index: 1; background: var(--panel-2); color: var(--muted);
             font-weight: 600; font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.07em;
             white-space: nowrap; box-shadow: inset 0 -1px 0 var(--line-strong); }
  tbody th { font-weight: 500; font-size: 0.9rem; white-space: nowrap; min-width: 10rem; }
  td { font-size: 0.88rem; }
  td.actions { min-width: 10rem; }
  /* Ten columns have to fit a 1280 window without the page scrolling sideways: the dense
     account table gets its own smaller type and padding, and every supplementary line stays on
     one line so a cell cannot be widened by a wrapped word. */
  .accounts-table { min-width: 68rem; font-size: 0.84rem; }
  .accounts-table th, .accounts-table td { padding: 0.5rem 0.55rem; }
  .accounts-table tbody th { min-width: 9.5rem; }
  .accounts-table td .sub { display: block; white-space: nowrap; }
  .accounts-table td[data-label="Places"] > span,
  .accounts-table td[data-label="Rows"] > span,
  .accounts-table td[data-label="Today"] > span { display: block; white-space: nowrap; }
  .sub { color: var(--muted); font-size: 0.75rem; font-weight: 400; margin-top: 0.15rem; }
  .muted { color: var(--muted); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere;
         font-size: 0.85em; }
  .size-line { display: block; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .meter { display: block; inline-size: 100%; max-width: 9rem; block-size: 5px; margin-top: 0.35rem;
           border-radius: 999px; background: var(--line); overflow: hidden; }
  .meter > span { display: block; block-size: 100%; inline-size: var(--used, 0%);
                  border-radius: inherit; transition: inline-size 0.25s ease;
                  background: color-mix(in srgb, var(--accent) 60%, var(--ok)); }

  .chip { display: inline-block; padding: 0.08rem 0.5rem; border-radius: 999px;
          border: 1px solid var(--line); font-size: 0.72rem; }
  .chip.active { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); }
  .chip.disabled { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, var(--line)); }
  .chip.unavailable { color: var(--bad); }
  .chip.live { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); }
  .chip.used { color: var(--muted); }
  .chip.expired { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, var(--line)); }
  .chip.soon { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 55%, var(--line)); background: color-mix(in srgb, var(--warn) 14%, transparent); }
  tr.missing td { color: var(--warn); }

  /* ---- account cards -------------------------------------------------------------------- */
  .accounts { display: grid; gap: 0.7rem; }
  .account { display: grid; gap: 0.75rem; padding: 1rem 1.05rem; border: 1px solid var(--line);
             border-radius: var(--radius); background: var(--panel-2); }
  .account:hover { border-color: var(--line-strong); }
  .account.is-unavailable { border-style: dashed; }
  .account-head { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
  .account-head h3 { margin: 0; font-size: 0.95rem; font-weight: 600; letter-spacing: 0.01em; }
  .account-head code { font-size: 0.95rem; color: var(--text); }
  .metrics .account-id { font-size: 0.72rem; overflow-wrap: anywhere; }
  .account-note { margin: 0; color: var(--muted); font-size: 0.82rem; }
  .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr));
             gap: 0.8rem 1rem; margin: 0; }
  .metrics dt { color: var(--muted); font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.07em; }
  .metrics dd { margin: 0.15rem 0 0; font-size: 0.9rem; font-variant-numeric: tabular-nums; }
  .metrics dd .hint { display: block; margin-top: 0.12rem; font-size: 0.72rem; }
  .metrics .meter { margin-top: 0.3rem; }
  .row-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center;
                 border-top: 1px solid var(--line); padding-top: 0.7rem; }
  .row-actions button, .row-actions details.action summary { font-size: 0.78rem; font-weight: 500; padding: 0.3rem 0.65rem;
                 background: transparent; border: 1px solid var(--line-strong); border-radius: 0.45rem;
                 color: var(--text); cursor: pointer; }
  .row-actions button:hover, .row-actions details.action summary:hover { border-color: var(--accent); background: var(--panel); }
  .row-actions button.danger, .row-actions details.danger summary { color: #ffb4ae; border-color: color-mix(in srgb, var(--bad) 45%, var(--line)); }
  .row-actions .sub { margin: 0; padding: 0.3rem 0.2rem; }
  .row-actions details.action { margin: 0; flex: 0 0 auto; }
  .row-actions details.action summary { display: inline-flex; align-items: center; gap: 0.3rem; list-style: none; }
  .row-actions details.action summary::-webkit-details-marker { display: none; }
  .row-actions details.action summary::after { content: '▾'; font-size: 0.7em; opacity: 0.7; }
  .row-actions details.action[open] { order: 10; flex-basis: 100%; }
  .row-actions details.action[open] summary::after { content: '▴'; }
  .row-actions details.action form { margin-top: 0.5rem; display: grid; gap: 0.5rem; padding: 0.7rem;
                 border: 1px solid var(--line); border-radius: 0.55rem; background: var(--panel); }
  .row-actions details.action form label { display: grid; gap: 0.25rem; font-size: 0.74rem; color: var(--muted); }

  /* ---- row actions ---------------------------------------------------------------------- */
  /* Three actions of one weight: a small button each, so nothing in the column looks like the one that matters. */
  td.actions { display: flex; flex-wrap: wrap; gap: 0.3rem; align-items: center; }
  td.actions form.inline { margin: 0; }
  td.actions button { font-size: 0.78rem; font-weight: 500; padding: 0.26rem 0.6rem;
                      background: transparent; border-color: var(--line-strong); color: var(--text); }
  td.actions button:hover { border-color: var(--accent); background: var(--panel-2); }
  td.actions button.danger { color: #ffb4ae; border-color: color-mix(in srgb, var(--bad) 45%, var(--line));
                             background: transparent; }
  td.actions button.danger:hover { background: rgba(248, 81, 73, 0.14); border-color: var(--bad); }
  /* Revoking one code is a row-scale action, not the page's headline: neutral until pointed at,
     then destructive. Eight live codes should not paint the table with primary buttons. */
  .codes td.actions button.revoke { color: var(--muted); }
  .codes td.actions button.revoke:hover { color: #ffb4ae; border-color: color-mix(in srgb, var(--bad) 55%, var(--line));
                                          background: rgba(248, 81, 73, 0.1); }
  .codes td.actions button.revoke:focus-visible { outline-color: var(--bad); }
  td.actions details.action { margin: 0; }
  td.actions details.action summary { display: inline-block; padding: 0.26rem 0.6rem;
                                      border: 1px solid var(--line-strong); border-radius: 0.45rem;
                                      font-size: 0.78rem; color: var(--text); }
  td.actions details.action summary:hover { border-color: var(--accent); }
  td.actions details.action[open] { flex-basis: 100%; }
  form.inline { display: inline-flex; gap: 0.35rem; align-items: end; margin: 0 0.35rem 0.35rem 0; }
  details.action { display: block; margin: 0 0 0.4rem; }
  details.action summary { cursor: pointer; color: var(--muted); font-size: 0.8rem;
                           padding: 0.15rem 0; list-style: none; }
  details.action summary::-webkit-details-marker { display: none; }
  details.action summary::after { content: ' ▾'; }
  details.action[open] summary::after { content: ' ▴'; }
  details.action form { margin-top: 0.4rem; display: grid; gap: 0.45rem; padding: 0.6rem;
                        border: 1px solid var(--line); border-radius: 0.5rem;
                        background: var(--panel-2); }
  details.action form label { display: grid; gap: 0.2rem; font-size: 0.72rem; color: var(--muted); }
  details.action.danger summary { color: #ffb4ae; }

  .codes td.state[data-state='live'] { color: var(--ok); }
  .codes td.state[data-state='used'] { color: var(--muted); }
  .codes td.state[data-state='expired'] { color: var(--warn); }
  /* Only the revoke form in a cell is inline; the mint form keeps its grid. */
  .codes table form { display: inline; }
  footer { margin-top: 2.75rem; padding-top: 1.25rem; border-top: 1px solid var(--line);
           color: var(--muted); font-size: 0.8rem; }
  /* A mailto in the footer is still a control a thumb has to hit. */
  footer a { display: inline-block; padding-block: 0.2rem; }

  /* ---- a phone gets cards, not a table that must be dragged sideways --------------------- */
  @media (max-width: 48rem) {
    main { padding: 0 0.9rem 3rem; }
    .top { position: static; background: none; backdrop-filter: none; box-shadow: none; }
    /* Five metrics one under another made a card a screen and a half tall. */
    .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.7rem 0.8rem; }
    .filters label, form.stack label { flex: 1 1 100%; }
    .filters a, .filters .hint { padding-bottom: 0; }
    /* The cards are not a scroll region: let them grow with their text. */
    .scroll-region { border: 0; background: transparent; overflow: visible; contain: none; }
    caption, thead { display: none; }
    table, .codes table, .accounts-table { min-width: 0; width: 100%; }
    tbody tr { display: block; border: 1px solid var(--line); border-radius: var(--radius);
               background: var(--panel); margin-bottom: 0.6rem; padding: 0.35rem 0.15rem; }
    tbody th, tbody td { display: grid; grid-template-columns: 7.5rem minmax(0, 1fr); gap: 0.2rem 0.6rem;
                         border-bottom: 1px solid var(--line); padding: 0.45rem 0.7rem;
                         white-space: normal; font-size: 0.86rem; align-items: start; }
    /* Every value sits in the second column, so supplementary lines stay under their value rather
       than drifting under the label in the narrow card. */
    tbody td > * { grid-column: 2; }
    tbody tr > *:last-child { border-bottom: 0; }
    /* The fingerprint, id and Details read as one card heading instead of three stacked stops. */
    .accounts-table tbody th { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.1rem 0.6rem;
                               min-width: 0; padding-bottom: 0.5rem; }
    .accounts-table tbody th .detail-link { margin-top: 0; }
    tbody th { font-size: 0.95rem; min-width: 0; }
    tbody td::before { content: attr(data-label); color: var(--muted); font-size: 0.72rem;
                       text-transform: uppercase; letter-spacing: 0.06em; padding-top: 0.15rem; }
    tbody th::before { content: none; }
    td.actions { min-width: 0; display: flex; flex-wrap: wrap; gap: 0.3rem; }
    .meter { max-width: none; }
    /* "96,960 / 1,400,000 (7%)" is one line in a table column; in a 132 px card it ran 36 px past the card and gave the
       page a horizontal scrollbar at 320. The ratio also drops under the percentage so it never breaks mid-number. */
    .size-line { white-space: normal; }
    .size-ratio { display: block; }
    .accounts-table td[data-label="Size"] .meter { margin-top: 0.1rem; }
    .accounts-table td[data-label="Size"] .sub { margin-top: 0; }
    /* An unavailable row has one long sentence, not a label/value pair: give it the full card
       width and put its End action under the sentence instead of in a narrow second column. */
    .accounts-table tr.is-unavailable td { grid-template-columns: minmax(0, 1fr); }
    .accounts-table tr.is-unavailable td::before { grid-column: 1; }
    .accounts-table tr.is-unavailable td > * { grid-column: 1; }
    .accounts-table tr.is-unavailable td .actions { justify-content: flex-start; }
  }
  /* ---- dense operator additions --------------------------------------------------------- */
  .page-nav { display: flex; gap: 0.15rem; flex-wrap: nowrap; margin: 0.55rem 0 0; border-bottom: 1px solid var(--line);
              overflow-x: auto; scrollbar-width: none; }
  .page-nav::-webkit-scrollbar { display: none; }
  .page-nav a { display: inline-flex; align-items: center; flex: 0 0 auto; min-block-size: 2.5rem;
                padding: 0 0.85rem; color: var(--muted); text-decoration: none; font-size: 0.84rem;
                white-space: nowrap; border-bottom: 2px solid transparent; border-radius: 0.5rem 0.5rem 0 0;
                margin-bottom: -1px;
                transition: color 0.15s ease, background-color 0.15s ease, border-color 0.15s ease; }
  .page-nav a:hover { color: var(--text); background: color-mix(in srgb, var(--panel) 72%, transparent); }
  .page-nav a:focus-visible { outline-offset: -2px; }
  .page-nav a[aria-current="page"] { color: var(--text); font-weight: 600; background: var(--accent-soft);
                                     border-bottom-color: var(--accent); }
  .range-row { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
  .range-tabs { display: inline-flex; gap: 0.25rem; margin: 0.55rem 0 0.2rem; padding: 0.2rem; border: 1px solid var(--line);
                border-radius: 999px; background: var(--panel-2); }
  /* The CSV link is a secondary control beside the range pills, not a stray line of text. */
  .range-row .export { display: inline-flex; align-items: center; min-block-size: 2.05rem; padding: 0.3rem 0.7rem;
                       border: 1px solid var(--line-strong); border-radius: 0.45rem; background: var(--panel);
                       color: var(--text); font-size: 0.78rem; font-weight: 500; text-decoration: none;
                       transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease; }
  .range-row .export:hover { border-color: var(--accent); background: var(--panel-2); color: var(--text); }
  .range-tabs a { padding: 0.18rem 0.6rem; border-radius: 999px; color: var(--muted); text-decoration: none; font-size: 0.78rem; }
  .range-tabs a:hover { color: var(--text); }
  .range-tabs a[aria-current="page"] { color: var(--bg); background: var(--accent); }
  body[data-page="accounts"] #usage, body[data-page="accounts"] #access, body[data-page="accounts"] #codes { display: none; }
  body[data-page="usage"] #accounts, body[data-page="usage"] #audit, body[data-page="usage"] #access, body[data-page="usage"] #codes { display: none; }
  body[data-page="invites"] #accounts, body[data-page="invites"] #audit, body[data-page="invites"] #usage { display: none; }
  body[data-page="account"] #accounts, body[data-page="account"] #audit, body[data-page="account"] #usage, body[data-page="account"] #access, body[data-page="account"] #codes { display: none; }
  .detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: 0.65rem 1rem; margin: 0.75rem 0; }
  /* Today's request figure is a strip, not a fact card: the number and its allowance first, then
     the three counts that break it down. */
  .today { display: grid; grid-template-columns: minmax(18rem, 2fr) repeat(3, minmax(6rem, 1fr));
           gap: 0.55rem 1.2rem; align-items: start; margin: 0.85rem 0 0.2rem; }
  .today > div { display: grid; gap: 0.15rem; align-content: start; }
  .today .wide { grid-column: auto; }
  .today > div > span { color: var(--muted); font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.07em; }
  .today strong { font-size: 0.95rem; font-variant-numeric: tabular-nums; }
  .today small { color: var(--muted); font-size: 0.72rem; }
  .today .meter { max-width: none; margin-top: 0.2rem; }
  .detail-grid > div { display: grid; gap: 0.15rem; align-content: start; }
  .detail-grid .wide { grid-column: span 2; }
  .detail-grid > div > span { color: var(--muted); font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.07em; }
  /* The relative hint inside a value is prose, not another uppercase label. */
  .detail-grid .hint { text-transform: none; letter-spacing: 0; }
  .detail-grid strong { font-size: 0.9rem; font-variant-numeric: tabular-nums; }
  .detail-grid small { color: var(--muted); font-size: 0.72rem; }
  /* The limit reads as the detail card's single action: separated from the facts above, and
     the note takes a line of its own under the row. */
  #account-detail form.form-row { margin: 0.9rem 0 0.15rem; padding-top: 0.8rem;
                                  border-top: 1px solid var(--line); }
  .detail-actions { margin-top: 0.7rem; padding-top: 0.7rem; border-top: 1px solid var(--line); }
  .detail-link { display: inline-block; margin-top: 0.2rem; }
  .audit-list { list-style: none; padding: 0; margin: 0.6rem 0 0.3rem; }
  .audit-list li { display: grid; grid-template-columns: 10rem minmax(9rem, 1fr) minmax(6rem, 0.8fr) minmax(8rem, 1fr);
                   gap: 0.2rem 0.9rem; align-items: baseline; padding: 0.42rem 0; border-top: 1px solid var(--line); }
  .audit-list li:first-child { border-top: 0; }
  .audit-when { display: grid; gap: 0.1rem; color: var(--muted); font-size: 0.78rem; font-variant-numeric: tabular-nums; }
  .audit-when small { font-size: 0.68rem; }
  .audit-what { font-size: 0.84rem; font-weight: 600; }
  .audit-detail { color: var(--muted); font-weight: 400; }
  .audit-list code { justify-self: start; }
  .audit-by { color: var(--muted); font-size: 0.8rem; text-align: right; }
  .top-actions { display: flex; align-items: center; gap: 0.55rem; flex-wrap: wrap; }
  .logout { display: inline-flex; align-items: center; min-block-size: 2.25rem; padding: 0.3rem 0.55rem;
            border: 1px solid transparent; border-radius: 0.45rem; font-size: 0.8rem; color: var(--muted);
            text-decoration: none; }
  .logout:hover { color: var(--text); border-color: var(--line); background: var(--panel-2); }
  .kpis { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-top: 0.5rem; }
  .kpi { display: inline-flex; align-items: baseline; gap: 0.35rem; padding: 0.28rem 0.62rem;
         border: 1px solid var(--line); border-radius: 0.5rem; line-height: 1.3;
         color: var(--muted); font-size: 0.76rem; background: var(--panel-2); }
  .kpi strong { color: var(--text); font-size: 0.92rem; font-weight: 650; letter-spacing: -0.01em;
                font-variant-numeric: tabular-nums; }
  /* ---- usage stat strip ----------------------------------------------------------------- */
  /* The usage page's six counts are the headline of that page, so they read as a strip of
     equal cards there. The accounts and invites strips keep their compact pills. */
  body[data-page="usage"] .kpis { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr));
                                  gap: 0.5rem; margin-top: 0.7rem; }
  body[data-page="usage"] .kpi { display: grid; align-content: start; gap: 0.15rem; padding: 0.55rem 0.7rem;
                                 border-radius: 0.55rem; background: linear-gradient(180deg, var(--panel), var(--panel-2));
                                 box-shadow: inset 0 1px 0 color-mix(in srgb, var(--line-strong) 55%, transparent);
                                 font-size: 0.72rem; line-height: 1.3; }
  body[data-page="usage"] .kpi strong { font-size: 1.3rem; font-weight: 650; line-height: 1.05;
                                        letter-spacing: -0.03em; color: var(--text); }
  .toolbar { display: flex; align-items: end; justify-content: space-between; gap: 0.75rem;
             flex-wrap: wrap; margin: 0.35rem 0 0.75rem; }
  .toolbar .filters { margin: 0; gap: 0.55rem; align-items: end; flex: 1 1 34rem; }
  .toolbar .filters label { font-size: 0.66rem; }
  .toolbar .filters input, .toolbar .filters select { max-width: 12rem; }
  .toolbar .button { align-self: end; }
  details.mint { flex: 0 0 auto; align-self: start; }
  /* A disclosure, not an input: compact, button-shaped, and still only as wide as its own words
     when the panel it opens spans the row. */
  details.mint summary { display: inline-flex; align-items: center; gap: 0.4rem; cursor: pointer;
                         min-block-size: 2.15rem; padding: 0.4rem 0.7rem;
                         border: 1px solid var(--line-strong); border-radius: 0.45rem;
                         background: var(--panel-2); color: var(--text);
                         font-size: 0.82rem; font-weight: 500; list-style: none; }
  details.mint summary:hover { border-color: var(--accent); background: var(--panel); }
  details.mint summary::-webkit-details-marker { display: none; }
  details.mint summary::after { content: '▾'; font-size: 0.7em; opacity: 0.7; }
  details.mint[open] summary::after { content: '▴'; }
  details.mint[open] { flex-basis: 100%; order: 10; }
  .mint-form { margin-top: 0.55rem; padding: 0.7rem 0.85rem; border: 1px solid var(--line);
               border-radius: var(--radius); background: var(--panel); }
  /* The one success panel on the operator page: a quiet green rail, then the codes as a grid so
     a batch of twenty does not become a screen of stacked fields. */
  .minted { margin: 0.65rem 0; padding: 0.8rem 0.9rem;
            border: 1px solid color-mix(in srgb, var(--ok) 55%, var(--line));
            border-left: 4px solid var(--ok);
            border-radius: var(--radius);
            background: rgba(63, 185, 80, 0.08);
            box-shadow: inset 0 1px 0 color-mix(in srgb, var(--ok) 18%, transparent); }
  /* The panel takes focus so a screen reader hears the status; it is not a control, so it does not
     need a focus ring around the whole card. */
  .minted:focus, .minted:focus-visible { outline: none; }
  .minted h2 { margin: 0 0 0.25rem; font-size: 0.95rem; }
  .minted p { margin: 0.2rem 0; color: var(--muted); font-size: 0.82rem; }
  .minted ul { list-style: none; padding: 0; margin: 0.5rem 0; display: grid;
               grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 0.35rem; }
  .minted input { width: 100%; padding: 0.5rem 0.6rem;
                  border-color: color-mix(in srgb, var(--ok) 30%, var(--line));
                  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                  font-size: 0.9rem; letter-spacing: 0.04em;
                  user-select: all; background: var(--panel-2); color: var(--text); }
  .minted input:focus-visible { outline: 2px solid var(--ok); outline-offset: 1px; }
  /* The account id is a secondary line under the fingerprint, not a paragraph: one line, then an
     ellipsis when the Account column is narrow. The full id is still on the Details page. */
  .accounts-table th { min-width: 0; }
  .accounts-table tbody th { min-width: 10rem; }
  .accounts-table th .account-id { display: block; max-width: 10rem; font-size: 0.64rem; font-weight: 400;
                                   color: var(--muted); white-space: nowrap;
                                   overflow: hidden; text-overflow: ellipsis; }
  .accounts-table td[data-label="Places"], .accounts-table td[data-label="Size"] {
    font-variant-numeric: tabular-nums; }
  .accounts-table thead th:nth-child(5), .accounts-table td[data-label="Places"] { text-align: right; }
  .accounts-table td.actions { display: table-cell; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.3rem; align-items: center; }
  .accounts-table td.actions details.action[open] { flex-basis: 100%; }
  .account { gap: 0.5rem; padding: 0.65rem 0.75rem; }
  .account-head h3, .account-head code { font-size: 0.88rem; }
  .metrics { grid-template-columns: repeat(auto-fit, minmax(6.8rem, 1fr)); gap: 0.45rem 0.8rem; }
  .metrics dd { font-size: 0.84rem; }
  .metrics .account-id { font-size: 0.66rem; }
  .row-actions { padding-top: 0.45rem; gap: 0.3rem; }
  section { padding: 0.85rem 0.95rem; margin-top: 0.75rem; }
  h2 { margin-bottom: 0.65rem; }
  .usage-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 0.55rem; margin-top: 0.6rem; }
  .usage-card { padding: 0.7rem 0.8rem; border: 1px solid var(--line); border-radius: 0.6rem;
                background: linear-gradient(180deg, var(--panel), var(--panel-2));
                box-shadow: inset 0 1px 0 color-mix(in srgb, var(--line-strong) 45%, transparent); }
  /* One heading rhythm across every card: a short label, then a hairline, then the content. */
  .usage-card h3 { margin: 0 0 0.55rem; padding-bottom: 0.4rem; border-bottom: 1px solid var(--line);
                   font-size: 0.76rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.07em; }
  .usage-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.2rem; }
  .usage-list li { display: flex; justify-content: space-between; gap: 0.6rem; font-size: 0.82rem; }
  .usage-list span { color: var(--muted); overflow-wrap: anywhere; }
  .usage-list strong { font-variant-numeric: tabular-nums; white-space: nowrap; text-align: right; }
  .usage-card.wide { grid-column: span 2; }
  .bar-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.38rem; }
  .bar-list li { display: grid; grid-template-columns: minmax(4.5rem, 8rem) minmax(2rem, 1fr) auto;
                 gap: 0.45rem; align-items: center; font-size: 0.82rem; line-height: 1.3; }
  .bar-label { color: var(--muted); overflow-wrap: anywhere; }
  .bar-track { display: block; height: 7px; border-radius: 999px; background: var(--line); overflow: hidden; }
  .bar-fill { display: block; height: 100%; width: var(--w, 0%); border-radius: inherit;
              background: color-mix(in srgb, var(--accent) 72%, var(--ok)); }
  .bar-list strong { min-width: 2.5ch; font-variant-numeric: tabular-nums; white-space: nowrap;
                     text-align: right; color: var(--text); font-weight: 600; }
  /* A faint grid behind the bars gives the heights something to sit on without adding labels. */
  .day-chart { display: flex; align-items: end; gap: 2px; height: 7rem; padding: 0.35rem 0 0;
               border-bottom: 1px solid var(--line-strong);
               background-image: repeating-linear-gradient(to top, var(--line) 0 1px, transparent 1px 25%); }
  .day-bar { flex: 1; min-width: 3px; height: var(--h, 4%); min-height: 3px; border-radius: 3px 3px 0 0;
             background: color-mix(in srgb, var(--accent) 75%, var(--ok));
             transition: background-color 0.15s ease, filter 0.15s ease; }
  /* A day with no opens is a gap in the chart, not a short bar: the 4% floor that keeps a
     single open visible would otherwise draw zero exactly like one. */
  .day-bar.is-empty { min-height: 0; background: transparent; }
  .day-bar:hover { background: var(--accent); filter: brightness(1.08); }
  .day-bar.is-empty:hover { background: transparent; }
  .day-labels { display: flex; justify-content: space-between; color: var(--muted); font-size: 0.68rem; padding-top: 0.25rem;
                font-variant-numeric: tabular-nums; }
  /* The bars answer "what did the period look like"; this line answers "how many" without a hover. */
  .chart-note { margin: 0.35rem 0 0; color: var(--muted); font-size: 0.76rem; font-variant-numeric: tabular-nums; }
  .chart-note strong { color: var(--text); font-weight: 600; }
  h2 .sub { font-size: 0.72rem; font-weight: 400; color: var(--muted); margin-left: 0.35rem; text-transform: none; letter-spacing: 0; }
  /* The notes are the last thing read, so they get a quiet panel rather than a third loud card. */
  footer details.about { margin-top: 0; border: 1px solid var(--line); border-radius: var(--radius);
                         background: var(--panel-2); overflow: hidden; }
  footer details.about summary { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
                                 min-block-size: 2.75rem; padding: 0.55rem 0.95rem; cursor: pointer;
                                 color: var(--muted); font-size: 0.82rem; letter-spacing: 0.01em;
                                 list-style: none; transition: color 0.15s ease, background-color 0.15s ease; }
  footer details.about summary::-webkit-details-marker { display: none; }
  /* A drawn caret, so it turns with the disclosure instead of swapping glyphs. */
  footer details.about summary::after { content: ''; flex: 0 0 auto; inline-size: 0.45rem; block-size: 0.45rem;
                                       border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
                                       transform: rotate(45deg); margin-inline-end: 0.15rem;
                                       transition: transform 0.15s ease; }
  footer details.about[open] summary::after { transform: rotate(225deg); }
  footer details.about summary:hover { color: var(--text); background: color-mix(in srgb, var(--accent) 8%, transparent); }
  footer details.about summary:focus-visible { outline-offset: -2px; color: var(--text); }
  footer details.about[open] summary { border-bottom: 1px solid var(--line); }
  footer details.about p { max-width: 70ch; margin: 0; padding-inline: 0.95rem; color: var(--muted);
                           font-size: 0.84rem; line-height: 1.65; }
  footer details.about p:first-of-type { padding-top: 0.7rem; }
  footer details.about p + p { margin-top: 0.6rem; }
  footer details.about p:last-of-type { padding-bottom: 0.95rem; }
  @media (max-width: 48rem) {
    .accounts { grid-template-columns: 1fr; }
    .toolbar .filters { flex-basis: 100%; }
    /* The request strip keeps its headline full width and puts the three breakdowns in pairs
       below it, instead of forcing the desktop's four columns onto a phone. */
    .today { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.6rem 0.9rem; }
    .today .wide { grid-column: 1 / -1; }
    .kpis { font-size: 0.72rem; gap: 0.35rem; }
    .kpi { padding: 0.26rem 0.55rem; }
    .kpi strong { font-size: 0.88rem; }
    body[data-page="usage"] .kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.4rem; }
    body[data-page="usage"] .kpi { padding: 0.5rem 0.6rem; }
    body[data-page="usage"] .kpi strong { font-size: 1.15rem; }
    /* One size down keeps the meta line together at 390 without elbowing the signed-in row
       beside it. */
    .top p { font-size: 0.72rem; letter-spacing: -0.005em; }
    .top-actions { gap: 0.45rem; }
    .who { white-space: normal; overflow-wrap: anywhere; }
    .page-nav { margin-inline: -0.9rem; padding-inline: 0.9rem; }
    .page-nav a { min-block-size: 2.75rem; padding-inline: 0.9rem; }
    .logout { min-block-size: 2.75rem; padding-inline: 0.5rem; }
    details.mint summary { min-block-size: 2.75rem; display: inline-flex; align-items: center; }
    .form-row { gap: 0.55rem; }
    .form-row label { flex: 1 1 100%; }
    .form-row button { width: 100%; justify-content: center; min-block-size: 2.75rem; }
    #account-detail form.form-row input { min-block-size: 2.75rem; }
    a.button { min-block-size: 2.75rem; }
    .row-actions button, .row-actions details.action summary,
    td.actions button, td.actions details.action summary {
      min-block-size: 2.75rem; padding-inline: 0.7rem; display: inline-flex; align-items: center;
    }
    .usage-card.wide { grid-column: auto; }
    /* Up to 90 bars share the card's width on a phone: let them shrink and close the gaps
       instead of pushing the page sideways. */
    .day-chart { gap: 1px; }
    .day-bar { min-width: 0; }
    .detail-grid .wide { grid-column: auto; }
    .audit-list li { grid-template-columns: 1fr auto; gap: 0.15rem 0.6rem; }
    /* The operator sits beside the moment, but the action and its target need the whole card:
       at 320 the old single-column text was 150px wide and wrapped to five or six lines. */
    .audit-what { grid-column: 1 / -1; }
    .audit-list li > code { grid-column: 1 / -1; }
    .audit-by { grid-column: 2; grid-row: 1; text-align: right; align-self: start; }
    .accounts-table td[data-label="Admitted"], .accounts-table td[data-label="First setup"] { display: none; }
    .accounts-table td[data-label="Places"] { text-align: left; }
    .minted input { font-size: 0.8rem; }
    /* The note panel keeps the same measure but a thumb-sized disclosure and tighter gutters. */
    footer { margin-top: 2rem; padding-top: 1rem; }
    footer details.about summary { padding-inline: 0.8rem; }
    footer details.about p { padding-inline: 0.8rem; }
  }
  @media (max-width: 26rem) {
    body[data-page="usage"] .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
    .page-nav a, tbody tr > *, .meter > span, .range-row .export, .day-bar { transition: none; }
    footer details.about summary, footer details.about summary::after { transition: none; }
  }
</style>
</head>
<body data-page="${pageKey}">
<a class="skip" href="#${pageKey === 'usage' ? 'usage' : pageKey === 'invites' ? 'codes' : pageKey === 'account' ? 'account-detail' : 'accounts'}">Skip to ${pageKey === 'usage' ? 'usage' : pageKey === 'invites' ? 'invites' : pageKey === 'account' ? 'account' : 'accounts'}</a>
<main>
<header class="top">
  <div class="brand">
    <span class="mark" aria-hidden="true">B</span>
    <div>
      <h1>Operator</h1>
      <p>Bookmarks · <span class="nowrap">generated ${formatTimestamp(summary.generatedAt)}</span> · all times IST</p>
    </div>
  </div>
  <div class="top-actions">
    ${operator ? `<span class="who">signed in as <strong>${escapeHtml(operator)}</strong></span>` : ''}
    <a class="logout" href="/auth/logout">Sign out</a>
  </div>
</header>
${pageNav}

${kpis}

${notice ? `<p class="notice" role="status" tabindex="-1" autofocus>${escapeHtml(notice)}</p>` : ''}

${
  freshCodes.length > 0
    ? `<section class="minted" role="status" aria-live="polite" tabindex="-1" autofocus>
  <h2>${freshCodes.length} new code${freshCodes.length === 1 ? '' : 's'}</h2>
  <p>Copy ${freshCodes.length === 1 ? 'it' : 'them'} now: this is the only time ${freshCodes.length === 1 ? 'it is' : 'they are'} shown.</p>
  <ul>${freshCodes.map((code) => `<li><input readonly value="${escapeHtml(code)}" aria-label="New invite code" /></li>`).join('')}</ul>
  <p class="hint">Shown once. A reload does not bring ${freshCodes.length === 1 ? 'it' : 'them'} back.</p>
</section>`
    : ''
}

${pageKey === 'invites' ? `<p class="banner ok">
  <strong>Invites are required.</strong> ${liveCodes} code${liveCodes === 1 ? '' : 's'} unspent.
</p>` : ''}
${canAct ? '' : `<p class="banner warn"><strong>Operator actions are not configured.</strong> Set <code>VAULT_ADMIN_SECRET</code> on this Worker and <code>ADMIN_SECRET</code> on <code>bookmarks</code> to enable disable and end.</p>`}
${
  unreachable > 0
    ? `<p class="banner warn"><strong>${unreachable} of ${allAccounts.length} account objects could not be read.</strong> Those rows are marked unavailable and are left out of the totals; the Registry still counts them.</p>`
    : ''
}

<section id="accounts" tabindex="-1">
<h2>Accounts</h2>
<div class="today" aria-label="Account requests today">
  <div class="wide"><span>Account requests today (lower bound)</span><strong>${escapeHtml(today.requests)} / 100,000 (${escapeHtml(today.usedPercent)}%)</strong><span class="meter" aria-hidden="true" style="--used: ${Math.max(0, Math.min(100, Number(today.usedPercent) || 0))}%"><span></span></span></div>
  <div><span>Reads</span><strong>${escapeHtml(today.reads)}</strong></div>
  <div><span>Writes</span><strong>${escapeHtml(today.writes)}</strong></div>
  <div><span>409 / 429</span><strong>${escapeHtml(today.conflicts)} / ${escapeHtml(today.throttles)}</strong></div>
</div>
<p class="hint">Worker and DO free allowance is 100,000 each; unauthenticated traffic is not in this sum. Alert at 70% and 90%${today.alerts.length ? ` — alert at ${today.alerts[0]}%` : ''}.</p>
<div class="toolbar">
  <form method="get" action="/accounts" class="filters" role="search" aria-label="Filter accounts">
    <label for="filter-state">State
      <select id="filter-state" name="state">
        <option value="all"${wantedState === 'all' ? ' selected' : ''}>All</option>
        <option value="active"${wantedState === 'active' ? ' selected' : ''}>Active</option>
        <option value="disabled"${wantedState === 'disabled' ? ' selected' : ''}>Disabled</option>
      </select>
    </label>
    <label for="filter-q">Account
      <input id="filter-q" name="q" value="${escapeHtml(q)}" autocomplete="off" placeholder="fingerprint or full id" />
    </label>
    <label for="sort">Sort
      <select id="sort" name="sort">
        <option value="fingerprint"${sortBy === 'fingerprint' ? ' selected' : ''}>Fingerprint</option>
        <option value="size"${sortBy === 'size' ? ' selected' : ''}>Largest first</option>
        <option value="last"${sortBy === 'last' ? ' selected' : ''}>Last sign-in</option>
        <option value="created"${sortBy === 'created' ? ' selected' : ''}>Newest first</option>
      </select>
    </label>
    <button type="submit">Apply</button>
    <a href="/accounts">Reset</a>
    <span class="hint">${accounts.length} of ${allAccounts.length}</span>
  </form>
  <a class="button button-quiet" href="/invites">New invite</a>
</div>

${rows ? rowsBlock : emptyState}
</section>

${detailBlock}

${auditBlock}

${usageBlock}

<section id="codes" class="block codes" tabindex="-1">
<h2>Invite codes</h2>
<details class="mint" open>
  <summary>Make codes…</summary>
  <form method="post" action="/invites" class="mint-form form-row" aria-label="Make invite codes">
    ${csrfInput}${filterFields}${codeField}
    <label for="mint-count"><span class="field-label">How many</span>
      <span class="field-control"><input id="mint-count" name="count" type="number" min="1" max="20" step="1" value="1" /></span>
    </label>
    <label for="mint-days"><span class="field-label">Expire in</span>
      <span class="field-control"><input id="mint-days" name="days" type="number" min="1" max="90" step="1" value="7" /> <span class="unit">days</span></span>
    </label>
    <button type="submit">Generate</button>
  </form>
</details>
${codesBlock}
<p class="hint">A code is named by a digest prefix, never by itself: the code exists only in the reply that made it.</p>
</section>


<section id="access" class="block" tabindex="-1">
<h2>Access</h2>
<form method="post" action="/cap" class="form-row" aria-label="Set the account cap">
  ${csrfInput}${filterFields}
  <label for="cap-max"><span class="field-label">Accounts allowed</span>
    <span class="field-control"><input id="cap-max" name="maxAccounts" type="number" min="0" max="5000" step="1" value="${escapeHtml(configuredMax)}" /></span>
  </label>
  <label for="cap-default"><span class="field-label">New account cloud limit</span>
    <span class="field-control"><input id="cap-default" name="defaultCapChars" type="number" min="${MIN_CAP_CHARS}" max="${MAX_CAP_CHARS}" step="1" value="${escapeHtml(configuredDefault)}" /> <span class="unit">characters</span></span>
  </label>
  <button type="submit">Save access settings</button>
  <span class="hint">lowering the account cap refuses the next account; it deletes nothing. The cloud limit applies to accounts created after this change.</span>
</form>

</section>


<footer>
  <details class="about">
    <summary>About these numbers</summary>
    <p>Each row shows its short fingerprint and its full account id; the same id is on the app's Settings → Sync screen, so a person can point to one row and know which vault it is. The fingerprint is keyed and cannot be worked out from the id. The operator cannot read a vault. <strong>Disable</strong> stops the server copy and sync and can be undone; it cannot take back a local copy, so the person keeps what they already have. <strong>End</strong> deletes the server copy, frees the slot, and cannot be undone.</p>
    <p>Support address in the disabled message: <a href="mailto:aravinth@332321.xyz">aravinth@332321.xyz</a>.</p>
  </details>
</footer>
</main>
</body>
</html>`;
}

/** A page with one message and a way back, used when an action is refused. */
export function renderNotice(title, why, { back = true, note = '' } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0a0e13; --panel: #10151c; --panel-2: #0c1117; --line: #222a33; --line-strong: #303a46;
    --text: #e6edf3; --muted: #8b949e; --accent: #58a6ff; --accent-soft: rgba(88, 166, 255, 0.14);
    --ok: #3fb950; --radius: 0.7rem;
  }
  * { box-sizing: border-box; }
  html { scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; }
  ::selection { background: color-mix(in srgb, var(--accent) 30%, transparent); color: var(--text); }
  body { margin: 0; min-height: 100vh; min-block-size: 100dvh;
         display: grid; place-items: center; padding: clamp(1rem, 4vw, 2.5rem);
         background: radial-gradient(120% 80% at 50% -10%, var(--accent-soft), transparent 62%), var(--bg);
         color: var(--text);
         font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
         overflow-wrap: break-word; }
  main { position: relative; overflow: hidden; width: 100%; max-width: 40rem;
         padding: clamp(1.25rem, 4vw, 2rem);
         border: 1px solid var(--line); border-radius: calc(var(--radius) + 0.2rem);
         background: linear-gradient(var(--panel), var(--panel-2));
         box-shadow: 0 30px 80px -56px #000,
                     inset 0 1px 0 color-mix(in srgb, var(--line-strong) 55%, transparent); }
  /* The rail and monogram are the same mark the main operator page carries. */
  main::before { content: "B"; display: grid; place-items: center;
                 inline-size: 2.2rem; block-size: 2.2rem; margin: 0 0 1rem;
                 border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--line));
                 border-radius: 0.65rem;
                 background: linear-gradient(145deg, var(--accent-soft),
                             color-mix(in srgb, var(--panel) 70%, var(--accent)));
                 color: var(--accent); font-size: 1.05rem; font-weight: 700; line-height: 1; }
  main::after { content: ""; position: absolute; inset: 0 0 auto; block-size: 3px;
                background: linear-gradient(90deg, transparent, var(--accent) 35% 65%, transparent);
                opacity: 0.55; pointer-events: none; }
  h1 { margin: 0 0 0.55rem; font-size: 1.22rem; font-weight: 650; letter-spacing: -0.02em; }
  p { margin: 0; }
  p[role="alert"] { margin: 0 0 1.4rem; padding: 0.75rem 0.9rem; border: 1px solid var(--line);
                    border-left: 3px solid color-mix(in srgb, var(--accent) 70%, var(--line));
                    border-radius: 0.5rem; background: var(--panel-2); color: var(--text);
                    font-size: 0.92rem; }
  p.gate-note { margin: 0; max-width: 60ch; color: var(--muted);
                font-size: 0.82rem; line-height: 1.55; }
  li { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
  button.copy { border: 1px solid color-mix(in srgb, var(--ok) 55%, var(--line)); background: transparent;
                color: var(--ok); border-radius: 0.45rem; padding: 0.25rem 0.6rem;
                font: inherit; cursor: pointer; }
  button.copy:hover { background: color-mix(in srgb, var(--ok) 14%, transparent); }
  a { color: var(--accent); text-underline-offset: 2px; }
  main > p:last-child a { display: inline-flex; align-items: center; justify-content: center;
                          min-block-size: 2.35rem; padding: 0.4rem 0.9rem;
                          border: 1px solid var(--line-strong); border-radius: 0.45rem;
                          background: var(--panel-2); color: var(--text);
                          font-size: 0.86rem; font-weight: 600; line-height: 1.2;
                          text-decoration: none;
                          transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease; }
  main > p:last-child a:hover { border-color: var(--accent); background: var(--panel); color: var(--text); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  @media (max-width: 26rem) {
    body { padding: 1rem; }
    main { padding: 1.15rem 1.05rem; border-radius: var(--radius); }
  }
  @media (prefers-reduced-motion: reduce) {
    main > p:last-child a { transition: none; }
  }
</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p role="alert">${escapeHtml(why)}</p>${note ? `<p class="gate-note">${escapeHtml(note)}</p>` : ''}${back ? '<p><a href="/accounts">Back to the accounts</a></p>' : ''}</main></body></html>`;
}
