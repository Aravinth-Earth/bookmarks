/**
 * The capture policy — the one place that decides what the extension may keep.
 *
 * The defaults are the promise: every visit is a candidate, nothing is gated, and collection is off until the
 * vault hands over a policy that says otherwise. Every field a stored or received object can carry is re-derived
 * here, so a hand-edited `chrome.storage` value cannot widen what is kept — a value that is not a number is not a
 * number, and undefined must not become "unlimited" — and a `0` means "no limit" only when it was written as one.
 *
 * Nothing here decides how a visit is grouped. Every visit keeps its own address and time; a site, a host and a
 * page are answers computed when the list is read, never a rule that folds or drops what was captured.
 *
 * Nothing in this file touches `chrome.*`: it is imported by the service worker and by `node --test` alike.
 */

export const MAX_URL_LENGTH = 2048;

export const DEFAULT_POLICY = Object.freeze({
  enabled: false,
  includeIncognito: false,
  /* A moment after which capture resumes. Zero means not paused; the app sets it, the collector reads it. */
  pausedUntil: 0,
  /* A year by default, so the visit log does not grow without bound. Zero keeps rows until they are cleared. */
  retentionDays: 365
});

/* A name that says it is a credential, whoever wrote it: `token`, `access_token`, `X-Amz-Security-Token`,
   `X-Amz-Signature`, `sentry_key`. Exact names cover the common ones; the fragments cover the prefixed forms a
   cloud storage or a single sign-on provider invents, which is where signed URLs live. */
const SECRET_EXACT = new Set([
  'token', 'auth', 'authorization', 'bearer', 'code', 'state', 'ticket', 'otp', 'nonce',
  'sig', 'key', 'pw', 'sid', 'session', 'sessionid', 'jsessionid', 'phpsessid'
]);

const SECRET_FRAGMENTS = [
  'token', 'secret', 'signature', 'password', 'passwd', 'credential', 'session', 'apikey', 'api_key',
  'api-key', 'accesskey', 'privatekey', 'authkey'
];

function namesASecret(name) {
  const lowered = name.toLowerCase();
  return SECRET_EXACT.has(lowered) || SECRET_FRAGMENTS.some((fragment) => lowered.includes(fragment));
}

/**
 * A URL as the extension stores it, or null.
 *
 * Only http and https are kept — `chrome://`, `brave://`, `file://` and an extension's own pages are not links
 * anyone can open again from a vault. The fragment is dropped: `#section` is the same document, and keeping it
 * would split one page into as many rows as it has anchors. Embedded credentials are removed and the query
 * parameters that name a secret are dropped, because this string is written to disk unencrypted.
 */
export function canonicalUrl(input) {
  if (typeof input !== 'string') return null;

  const trimmed = input.trim();
  if (trimmed === '' || trimmed.length > MAX_URL_LENGTH) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  /* A trailing dot is the fully qualified spelling of the same host: `example.com.` and `example.com` are one site,
     and keeping both split one site's visits across two rows until one of them was added. The vault drops it on the
     way in; the extension drops it here so the row it writes is the row the vault would have made. */
  if (parsed.hostname.length > 1 && parsed.hostname.endsWith('.')) parsed.hostname = parsed.hostname.slice(0, -1);

  if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') return null;

  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';

  for (const name of [...parsed.searchParams.keys()]) {
    if (namesASecret(name)) parsed.searchParams.delete(name);
  }

  const href = parsed.href;
  return href.length > MAX_URL_LENGTH ? null : href;
}

/* Only a number is a number. `Number(null)` is 0 and `Number('')` is 0, and both of those would have turned a
   corrupted value into "unlimited" — the opposite of what the default is for. */
function whole(value, fallback, minimum) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) return fallback;
  return value;
}

/** A policy as the extension will hold it. Unknown fields are dropped, not carried forward. */
export function normalizePolicy(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};

  return {
    enabled: source.enabled === true,
    includeIncognito: source.includeIncognito === true,
    pausedUntil: whole(source.pausedUntil, 0, 0),
    retentionDays: whole(source.retentionDays, DEFAULT_POLICY.retentionDays, 0)
  };
}

