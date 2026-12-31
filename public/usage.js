import { t } from './i18n.js';

/**
 * Bookmarks — the optional usage choice and its small, one-way event.
 *
 * The choice belongs to this browser installation, not to the sealed vault: another device asks
 * for itself. A random id exists only after someone shares; the server hashes it and stores the
 * hash. The payload never names an account, a phrase, a URL or a bookmark.
 */

const CONSENT_KEY = 'bookmarks-usage-consent';
const INSTALL_KEY = 'bookmarks-usage-install';
const SENT_KEY = 'bookmarks-usage-sent-day';

export const USAGE_TIERS = Object.freeze(['off', 'basic', 'detail']);

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function read(key) {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    storage()?.setItem(key, value);
  } catch {
    /* A refused store simply means this device does not report; nothing else depends on it. */
  }
}

function remove(key) {
  try {
    storage()?.removeItem(key);
  } catch {
    /* nothing to remove */
  }
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function randomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function usageConsent() {
  const raw = read(CONSENT_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return USAGE_TIERS.includes(parsed?.tier) ? { tier: parsed.tier, at: parsed.at ?? null } : null;
  } catch {
    return null;
  }
}

export function usageTier() {
  return usageConsent()?.tier ?? null;
}

export function usageDecided() {
  return usageConsent() !== null;
}

export function setUsageTier(tier) {
  if (!USAGE_TIERS.includes(tier)) return null;
  const at = new Date().toISOString();
  write(CONSENT_KEY, JSON.stringify({ tier, at }));
  if (tier === 'off') {
    remove(INSTALL_KEY);
    remove(SENT_KEY);
  } else if (!read(INSTALL_KEY)) {
    write(INSTALL_KEY, randomId());
  }
  return { tier, at };
}

export function usageBucket(count) {
  if (!Number.isInteger(count) || count <= 0) return '0';
  if (count <= 10) return '1-10';
  if (count <= 50) return '11-50';
  if (count <= 200) return '51-200';
  if (count <= 500) return '201-500';
  return '500+';
}

export function usagePlatform() {
  return /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent ?? '') ? 'mobile' : 'desktop';
}

export function usageFormat(kdf) {
  return kdf === 'argon2id' ? 'argon2id-v1' : 'pbkdf2-v1';
}

export function usageWords(kdf) {
  return kdf === 'argon2id' ? 20 : 13;
}

/**
 * Send one event, at most once a day for opens and creates. A missing choice or a refused
 * request is silent: the vault never waits on this.
 */
export async function sendUsage({ event, app, kdf, count, sync, force = false }) {
  const consent = usageConsent();
  if (!consent || consent.tier === 'off') return false;
  const install = read(INSTALL_KEY);
  if (!install) return false;

  const day = today();
  if (!force && event !== 'delete' && read(SENT_KEY) === day) return true;

  const body = {
    v: 1,
    event,
    install,
    app: typeof app === 'string' && app !== '' ? app : 'unknown',
    format: usageFormat(kdf),
    words: usageWords(kdf),
    sync: sync === true,
    platform: usagePlatform(),
    tier: consent.tier
  };
  if (consent.tier === 'detail') body.bookmarks = Number.isInteger(count) ? count : 0;
  else body.bucket = usageBucket(count);

  try {
    const response = await fetch('/api/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: event === 'delete'
    });
    if (!response.ok && response.status !== 204) return false;
    if (event !== 'delete') write(SENT_KEY, day);
    return true;
  } catch {
    return false;
  }
}

export async function optOutUsage({ app, kdf, count, sync } = {}) {
  const consent = usageConsent();
  if (consent && consent.tier !== 'off' && read(INSTALL_KEY)) {
    await sendUsage({ event: 'delete', app, kdf, count, sync, force: true });
  }
  setUsageTier('off');
}

export function usageDetail(tier) {
  if (tier === 'detail') return t('Anonymous basics plus an exact bookmark count');
  if (tier === 'basic') return t('Anonymous vault basics only');
  return t('Not sharing usage data');
}
