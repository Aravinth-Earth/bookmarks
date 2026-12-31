/**
 * Collected links — the page's half of the bridge.
 *
 * The extension keeps a list of the addresses this browser opened; this module is how the vault asks for it. The
 * two parcels ship separately and share no build step, so `BRIDGE_SOURCE`, `PAGE_SOURCE` and `BRIDGE_VERSION` are
 * written in both and compared by `scripts/check.mjs`. Everything else here is the page's own.
 *
 * The transport is `window.postMessage` to a content script the extension injects into this origin: no route on
 * the Worker, no network request from the extension, and nothing for the page's content security policy to allow.
 * A reply that does not arrive is not an error — the extension is optional, and the answer to "is it installed?"
 * is a timeout.
 */

export const BRIDGE_SOURCE = 'bookmarks-collector';
export const PAGE_SOURCE = 'bookmarks-page';
export const BRIDGE_VERSION = 3;
/* The previous bridge version, still spoken only to read an installed extension's count rows while it is being
   updated. Nothing is written through it; the page asks for a snapshot and accepts one that carries `items`. */
export const LEGACY_BRIDGE_VERSION = 2;

/* Long enough for a waking service worker, short enough that a page with no extension does not sit waiting. */
export const REPLY_TIMEOUT_MS = 1200;

/** A reply as the rest of the page reads it: a snapshot, a count, or nothing. */
export function isSnapshot(reply) {
  return Boolean(reply) && reply.ok === true && Array.isArray(reply.visits) && Boolean(reply.policy);
}

/** A snapshot from the previous bridge version: address rows with counts and no per-visit times. */
export function isLegacySnapshot(reply) {
  return Boolean(reply) && reply.ok === true && Array.isArray(reply.items) && Boolean(reply.policy);
}

/**
 * The page's handle on the extension.
 *
 * `request` resolves with the reply, or with null when nothing answers inside the timeout — which is what an
 * uninstalled, disabled or asleep-and-unreachable extension looks like, and all three are the same thing to the
 * page: show nothing and stay quiet.
 */
export function createBridge({ window: host = window, timeout = REPLY_TIMEOUT_MS } = {}) {
  const waiting = new Map();
  const listeners = new Set();
  let nextId = 1;
  /* When the last late answer was turned into a fresh request, so a slow extension cannot make the two ping-pong. */
  let lastLateRetry = 0;
  const LATE_RETRY_GAP_MS = 1000;
  /* An extension that answers in another version is installed and awake, just older than this page. It is not silence:
     saying "not installed" to someone who installed it sends them to install it again. */
  let outdated = false;

  function onMessage(event) {
    if (event.source !== host) return;

    const data = event.data;
    if (!data || data.source !== BRIDGE_SOURCE) return;
    if (data.version === LEGACY_BRIDGE_VERSION) {
      /* An extension from before this page still answers the older request. Its snapshot is read for the count
         rows it has; the page keeps saying the extension is out of date, because it cannot send it a policy. */
      outdated = true;
      if (data.id !== undefined && waiting.has(data.id)) {
        const settle = waiting.get(data.id);
        waiting.delete(data.id);
        settle(data.reply ?? null);
        return;
      }
      if (data.changed !== undefined) {
        for (const listener of listeners) listener(data.changed);
      }
      return;
    }
    if (data.version !== BRIDGE_VERSION) {
      outdated = true;
      return;
    }
    outdated = false;

    if (data.id !== undefined && waiting.has(data.id)) {
      const settle = waiting.get(data.id);
      waiting.delete(data.id);
      settle(data.reply ?? null);
      return;
    }

    /* An answer that nobody is waiting for any more arrived after the timeout. The extension is awake; it is just
       slower than the wait. Asking again now costs nothing and is answered by a warm worker, where the next poll would
       have sent the same slow request and given up on it in the same way — which is how a section can stay empty for a
       whole session with a working extension behind it. */
    if (data.id !== undefined && data.reply && Date.now() - lastLateRetry >= LATE_RETRY_GAP_MS) {
      lastLateRetry = Date.now();
      for (const listener of listeners) listener('late-reply');
      return;
    }

    if (data.changed !== undefined) {
      for (const listener of listeners) listener(data.changed);
    }
  }

  host.addEventListener('message', onMessage);

  function send(type, payload = null) {
    return new Promise((resolve) => {
      const id = nextId;
      nextId += 1;

      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve(null);
      }, timeout);

      waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });

      host.postMessage({ source: PAGE_SOURCE, version: BRIDGE_VERSION, id, type, payload }, host.location.origin);
      /* A read-only request also goes out in the older shape: an extension that has not updated yet ignores the
         version-3 message and answers this one. Nothing that writes a policy is sent twice. */
      if (type === 'request' || type === 'hello') {
        host.postMessage({ source: PAGE_SOURCE, version: LEGACY_BRIDGE_VERSION, id, type, payload }, host.location.origin);
      }
    });
  }

  return {
    hello: () => send('hello'),
    request: () => send('request'),
    dismiss: (urls) => send('dismiss', urls),
    clear: () => send('clear'),
    setPolicy: (policy) => send('policy', policy),
    importHistory: (options) => send('import-history', options),
    backup: () => send('backup'),
    restore: (items) => send('restore', items),
    ack: (keys) => send('ack', keys),
    incognito: () => send('incognito'),

    /** Whether the last thing the extension said came from another version of the bridge. */
    outdated: () => outdated,

    /** Called whenever the extension says the collected list moved — a new tab, an approval, an exclusion. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    close() {
      host.removeEventListener('message', onMessage);
      listeners.clear();
      for (const settle of waiting.values()) settle(null);
      waiting.clear();
    }
  };
}
