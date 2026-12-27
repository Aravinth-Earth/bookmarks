/**
 * The service worker: tab events in, storage out, answers back.
 *
 * Every decision lives in `collector-core.js` so this file is only wiring — and wiring is the part that cannot be
 * tested without a browser, which is why it is kept to nothing else. Nothing here throws out of a listener: a
 * rejected promise in a tab handler is a tab the person cannot use.
 *
 * One event is a visit: the tab committed a new address. How long the page stayed open and which tab is in front
 * are not observed — this worker has no timer, no dwell state and nothing to remember about a tab.
 */

import { BRIDGE_VERSION, TYPES } from './protocol.js';
import { createCollector } from './collector-core.js';
import { sameLoad } from './loads.js';
import { createIdbPersistent, createStoragePersistent } from './visit-store.js';

const TIDY_ALARM = 'collector-tidy';
const TIDY_MINUTES = 360;
const CHANGED = 'collected-changed';

/* The rows are for the worker's own pages and the vault bridge, never for a content script. `storage.local` is
   readable from a content script by default; this closes the side door while the bridge keeps its explicit
   message channel. An older Chromium has no setter, in which case the call is simply skipped. */
try {
  if (typeof chrome.storage.local.setAccessLevel === 'function') {
    chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  }
} catch {
  /* A browser without the setter still has the bridge's origin check; this is defence in depth, not the guard. */
}

/* Who may talk to this worker, and which tabs hear about a change, are one answer: the vault page the manifest
   injects the bridge into. Reading it from the manifest means the extension cannot name an origin the guard has
   not reviewed, and the local dev server is covered without a second copy of the address here. */
const VAULT_PATTERNS = (chrome.runtime.getManifest().content_scripts ?? []).flatMap((script) => script.matches ?? []);
const VAULT_ORIGINS = new Set(VAULT_PATTERNS.map((pattern) => new URL(pattern.replaceAll('*', 'x')).origin));

/**
 * The same origins without their port.
 *
 * A match pattern cannot name a port, and a loopback vault runs on whatever port the developer's server picked, so
 * an exact origin comparison refuses every local vault except the one port the pattern happened to spell out.
 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const VAULT_HOSTS = new Set(
  [...VAULT_ORIGINS].filter((origin) => LOOPBACK.has(new URL(origin).hostname)).map((origin) => {
    const url = new URL(origin);
    return `${url.protocol}//${url.hostname}`;
  })
);

/**
 * Where the vault lives, taken from the one place that names it — the content script's own matches — so no origin is
 * written down twice and a review of the manifest covers this too.
 *
 * The vault owns the root of its origin, so the match's path (`/*`) names no address of its own: the origin is the
 * whole of it, and the query is the setup question.
 */
const VAULT_HOME_URL = (() => {
  const pattern = VAULT_PATTERNS.find((entry) => entry.startsWith('https://')) ?? VAULT_PATTERNS[0] ?? '';
  if (pattern === '') return null;
  return `${new URL(pattern.replaceAll('*', 'x')).origin}/`;
})();

const VAULT_SETUP_URL = VAULT_HOME_URL === null ? null : `${VAULT_HOME_URL}?collector=installed`;

/* The toolbar is a door, not a second settings page: one press opens the vault, where the list and every choice
   about it already live. Without this the icon was a badge and nothing else. */
chrome.action.onClicked.addListener(() => {
  if (VAULT_HOME_URL === null) return;
  chrome.tabs.create({ url: VAULT_HOME_URL }).catch(() => {});
});

/** Before the vault has answered, the toolbar says so; afterwards it says nothing. */
async function clearSetupHint() {
  await chrome.action.setBadgeText({ text: '' });
  await chrome.action.setTitle({ title: 'Bookmarks — collected links' });
}

/* The policy and the pre-visit rows stay in `chrome.storage.local`; the visit log itself is an IndexedDB store so
   one visit is one write. A worker without IndexedDB (the Node test harness) keeps both in the key-value store. */
const persistent = createStoragePersistent(chrome.storage.local);
const visits = createIdbPersistent() ?? persistent;

const collector = createCollector({
  persistent,
  visits,
  skipOrigins: [...VAULT_ORIGINS],
  skipHosts: [...VAULT_HOSTS]
});

/* What the vault tabs were last told. A reply to the page is not news, so nothing is pushed unless this actually
   moved — pushing on every answer turned the page's re-read into a loop that repainted the section many times a
   second. The signature carries the counts as well as the addresses: a fourth visit to a row already held is a
   change the vault has to hear about, and the number of rows does not move for it. */
let announced = null;

function signature(items) {
  return items
    .map((item) => `${item.url}:${item.visits}`)
    .join('|');
}

/**
 * Announce that the list moved — to the open vault tabs, and nowhere else.
 *
 * The toolbar used to carry a count of what was held, capped at "9+". It told nobody anything they could act on,
 * it could not tell 10 from 400, and it put a number about someone's browsing on screen for whoever walked past.
 * The only thing the icon says now is that setup has not been finished; once the vault has answered, it says
 * nothing at all.
 */
async function badge() {
  try {
    const { policy, items } = await collector.list();
    const count = policy.enabled ? items.length : 0;
    await chrome.action.setBadgeText({ text: '' });


    const stamp = signature(items);
    if (stamp === announced) return;
    announced = stamp;

    /* Every vault tab still open hears about it, in every window: the section counts a browser-wide list, so a
       count that only refreshed on reload would be wrong the moment two windows are open. */
    for (const tab of await chrome.tabs.query({ url: VAULT_PATTERNS })) {
      if (typeof tab.id === 'number') {
        chrome.tabs.sendMessage(tab.id, { type: CHANGED, payload: { count } }).catch(() => {});
      }
    }
  } catch {
    /* A badge that cannot be drawn is not worth a broken worker. */
  }
}

/** The alarm is created on install and re-created after any restart, because a worker restart does not keep it. */
function ensureAlarm() {
  chrome.alarms.get(TIDY_ALARM, (alarm) => {
    if (!alarm) chrome.alarms.create(TIDY_ALARM, { periodInMinutes: TIDY_MINUTES });
  });
}

/**
 * One finished page load is one visit.
 *
 * `status: 'complete'` fires once for each document a tab finishes loading, which makes a reload, a duplicated tab
 * and a new window each count on their own — there is no timer and nothing to compare against a previous visit.
 * The address is read from the tab rather than from `info.url`, because on a plain reload nothing about the URL
 * changed and `info.url` is absent.
 */
const recentLoads = new Map();

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status !== 'complete') return;

  const url = tab?.url ?? '';
  if (!/^https?:/i.test(url)) return;

  /* A page that boots a client-side router can finish the same document twice; one document is one visit. */
  const now = Date.now();
  const previous = recentLoads.get(tabId);
  if (sameLoad(previous, { url, now })) return;
  recentLoads.set(tabId, { url, at: now });
  if (recentLoads.size > 200) recentLoads.delete(recentLoads.keys().next().value);

  collector.capture(url, { incognito: tab?.incognito === true }).then(badge).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => recentLoads.delete(tabId));

chrome.runtime.onInstalled.addListener(async (details) => {
  ensureAlarm();
  void badge();

  /* A first install, and only a first install, opens the vault to ask the one question worth asking: which vault
     these addresses belong to, and that nothing leaves this device. An update interrupts nobody — the vault states
     its policy on the next unlock, and a fresh tab in the middle of someone's work is a rude way to be updated. */
  if (details?.reason !== 'install' || !VAULT_SETUP_URL) return;

  try {
    await sweepOpenTabs();
    await chrome.tabs.create({ url: VAULT_SETUP_URL });
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#1f6feb' });
    await chrome.action.setTitle({ title: 'Finish setting up collected links' });
  } catch {
    /* A tab that cannot be opened is not worth a broken worker; the toolbar title still says what to do. */
  }
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  void badge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== TIDY_ALARM) return;
  collector.tidy().then(badge);
});

/**
 * This profile's history, one visit at a time.
 *
 * `chrome.history.search` gives one entry per address with a count, not the individual visits; `getVisits` gives
 * the visit list for one address with its own `visitTime` and browser `visitId`. So the read walks the address
 * list in fixed windows, then asks each address for its visits, and hands them over in batches. The browser's
 * `visitId` is the idempotency key, so a re-run — including one after the worker stopped midway — adds only what
 * is new.
 */
const HISTORY_WINDOW_MS = 30 * 86_400_000;
const HISTORY_BATCH = 500;

async function listHistoryUrls({ days = 0 } = {}) {
  if (!chrome.history?.search) return [];

  /* The range is chosen on the import page before the prompt: zero means the whole profile, a positive number is that
     many days back. Nothing is read outside it. */
  const floor = Number.isInteger(days) && days > 0 ? Date.now() - days * 86_400_000 : 0;
  const urls = new Set();
  let end = Date.now();
  while (end > floor) {
    const start = Math.max(floor, end - HISTORY_WINDOW_MS);
    const chunk = await chrome.history.search({ text: '', startTime: start, endTime: end, maxResults: 100_000 });
    for (const entry of chunk) {
      if (entry && typeof entry.url === 'string') urls.add(entry.url);
    }
    if (start <= floor) break;
    end = start;
  }
  return [...urls];
}

async function readHistoryVisits({ days = 0, onProgress = null } = {}) {
  const urls = await listHistoryUrls({ days });
  const totals = { imported: 0, duplicate: 0, excluded: 0, invalid: 0 };
  let batch = [];
  let done = 0;

  async function flush() {
    if (batch.length === 0) return;
    const { counts } = await collector.importVisits(batch);
    for (const key of Object.keys(totals)) totals[key] += counts[key] ?? 0;
    batch = [];
    if (onProgress) onProgress({ done, total: urls.length });
  }

  for (const url of urls) {
    done += 1;
    let visits = [];
    try {
      visits = typeof chrome.history?.getVisits === 'function' ? await chrome.history.getVisits({ url }) : [];
    } catch {
      visits = [];
    }
    for (const visit of visits) {
      if (!visit || !Number.isFinite(visit.visitTime)) continue;
      batch.push({ url, visitedMs: visit.visitTime, visitId: visit.visitId });
      if (batch.length >= HISTORY_BATCH) await flush();
    }
  }
  await flush();
  return { urls: urls.length, counts: totals };
}

/** Whether the person has allowed this extension in Incognito. The toggle is theirs; this only reports it. */
function incognitoAllowed() {
  return new Promise((resolve) => {
    if (typeof chrome.extension?.isAllowedIncognitoAccess !== 'function') {
      resolve(false);
      return;
    }
    chrome.extension.isAllowedIncognitoAccess((allowed) => resolve(allowed === true));
  });
}

/**
 * Count the tabs that are already open.
 *
 * A fresh install, and a person switching collection on, both arrive with a window full of tabs that were opened
 * before there was anything counting them. They are captured once, into the local rows only: an open tab is a
 * visit the person already made, not one they are making now, so nothing here is pushed anywhere.
 */
async function sweepOpenTabs() {
  const tabs = await chrome.tabs.query({});
  let captured = 0;
  for (const tab of tabs) {
    const url = tab?.url ?? '';
    if (!/^https?:/i.test(url)) continue;

    /* The sweep and a tab's own complete event can describe the same load. If the event already
       did, this tab is not a second visit. */
    if (sameLoad(recentLoads.get(tab.id), { url, now: Date.now() })) continue;

    try {
      /* `capture` answers "off" without writing when collection is off, which is the answer a fresh install gets:
         the marker below is withheld in that case, so switching collection on later still sweeps. */
      const answer = await collector.capture(url, { incognito: tab.incognito === true });
      if (answer === 'captured') {
        captured += 1;
        /* A tab opened while the sweep is running also gets its own `onUpdated` complete event. Remember the sweep's
           read as the load, so that event is the same visit rather than a second one. */
        recentLoads.set(tab.id, { url, at: Date.now() });
        if (recentLoads.size > 200) recentLoads.delete(recentLoads.keys().next().value);
      }
    } catch {
      /* One tab that cannot be counted is not a reason to stop sweeping the others. */
    }
  }

  const { policy } = await collector.list();
  if (policy.enabled) await chrome.storage.local.set({ sweptAt: new Date().toISOString() });
  await badge();
  return captured;
}

/**
 * Who may talk to this worker.
 *
 * The vault's page is the only thing that should ever carry a policy or an approval, and it speaks through a
 * content script injected on one origin. Everything else — another extension, a page that somehow got a handle, a
 * frame on a look-alike host — is refused before any handler runs, because the handler's first act would be to hand
 * back every collected address.
 */
function trusted(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;

  /* The extension's own pages are this extension, not a site that happens to be framing one. The import page is
     the only one that messages the worker, and it lives in a tab, so the origin checks below would refuse it. */
  if (typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''))) return true;

  if (!sender.tab) return true;
  if (VAULT_ORIGINS.has(sender.origin)) return true;

  /* A local vault: the host must be one the manifest named, and the port is the developer's business. */
  let url;
  try {
    url = new URL(sender.origin);
  } catch {
    return false;
  }
  return LOOPBACK.has(url.hostname) && VAULT_HOSTS.has(`${url.protocol}//${url.hostname}`);
}

async function handle(message) {
  switch (message.type) {
    case TYPES.hello:
    case TYPES.request: {
      const snapshot = await collector.snapshot(message.payload ?? {});
      return { ok: true, version: BRIDGE_VERSION, ...snapshot };
    }

    case TYPES.policy: {
      const policy = await collector.setPolicy(message.payload ?? {});
      /* A vault has stated what it wants, so the "finish setting up" hint has done its job. */
      if (policy.enabled) await clearSetupHint();

      /* Switching collection on counts the tabs that are already open, once. Rows that already exist keep their
         counts: a sweep is a catch-up for the window in front of the person, not a recount. */
      if (policy.enabled) {
        const { sweptAt } = await chrome.storage.local.get('sweptAt');
        if (!sweptAt) await sweepOpenTabs();
      }
      return { ok: true, policy };
    }

    case TYPES.promote:
      return { ok: true, promoted: await collector.promote(message.payload ?? []) };

    case TYPES.dismiss:
      return { ok: true, removed: await collector.dismiss(message.payload ?? []) };

    case TYPES.exclude: {
      /* The page sends `{ entries, keep }` since 0.2.12; an older page sends the bare list. */
      const payload = message.payload;
      const entries = Array.isArray(payload) ? payload : payload?.entries ?? [];
      const keep = !Array.isArray(payload) && payload?.keep === true;
      return { ok: true, policy: await collector.exclude(entries, { keep }) };
    }

    case TYPES.clear:
      await collector.clear();
      return { ok: true, removed: 0 };

    case TYPES.revoke: {
      const { policy } = await collector.list();
      return { ok: true, policy: await collector.setPolicy({ ...policy, enabled: false }) };
    }

    /* Reading this profile's history happens once, on a page that has already told the person what it does. The
       rows land in the collected list, and only an address the collector already counts by its own rules is
       kept by the fold. */
    case TYPES.importHistory: {
      /* History is an optional permission, so it may not be held at all. A service worker has no gesture, so it cannot
         ask here: the tab with the button is opened instead, and the answer says why nothing was read. */
      const held = await chrome.permissions.contains({ permissions: ['history'] }).catch(() => false);
      if (!held) {
        await chrome.tabs.create({ url: chrome.runtime.getURL('import.html') }).catch(() => {});
        return { ok: false, reason: 'permission' };
      }

      /* The grant belongs to this one read. It is taken back here, after the read and before the fold, so a page
         closed mid-import cannot leave the extension holding history access. The import page removes it too; a
         second removal is a no-op. */
      let result;
      try {
        result = await readHistoryVisits({
          days: message.payload?.days ?? 0,
          onProgress: (progress) => {
            if (typeof chrome.runtime.sendMessage === 'function') {
              chrome.runtime.sendMessage({ type: 'import-progress', payload: progress }).catch(() => {});
            }
          }
        });
      } finally {
        try {
          await chrome.permissions.remove({ permissions: ['history'] });
        } catch {
          /* A browser that cannot remove it still has the one read this call made. */
        }
      }
      return { ok: true, entries: result.urls, counts: result.counts };
    }

    case TYPES.incognito:
      return { ok: true, allowed: await incognitoAllowed() };

    /* The plain export carries the collected list beside the vault; these two put it back on the other side. Only the
       trusted vault page can ask, like every other type here. */
    case TYPES.backup:
      return { ok: true, items: await collector.backup() };

    case TYPES.restore:
      return { ok: true, ...(await collector.restore(message.payload ?? [])) };

    case TYPES.ack:
      return { ok: true, ...(await collector.ack(message.payload ?? [])) };

    default:
      return { error: 'refused' };
  }
}

/* `return true` is what keeps the channel open for the asynchronous reply; without it the page sees `undefined` and
   the collected section never fills. */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (!trusted(sender)) {
    sendResponse({ error: 'refused' });
    return false;
  }

  handle(message)
    /* A thrown error is answered with a word, never with its text: an exception message is written by whatever
       failed, and that is not something to hand back over a channel. */
    .then((reply) => sendResponse(reply))
    /* Answering the page is not a change: re-announcing it here made the page re-read, which announced again. */
    .catch(() => sendResponse({ error: 'refused' }));

  return true;
});
