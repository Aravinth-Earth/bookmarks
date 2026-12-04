/**
 * The service worker's wiring: an install asks the one setup question, an update interrupts nobody.
 *
 * The worker is loaded with a fake `chrome`, so the listener it registers is the thing under test — the same code the
 * browser runs, not a copy of its condition.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const calls = { created: [], titles: [], badges: [], accessLevel: null };
const listeners = {};

globalThis.chrome = {
  action: {
    setBadgeText: async ({ text }) => { calls.badges.push(text); },
    setTitle: async ({ title }) => { calls.titles.push(title); },
    setBadgeBackgroundColor: async () => {},
    onClicked: { addListener: (fn) => { listeners.clicked = fn; } }
  },
  alarms: {
    get: (_name, callback) => callback(null),
    create: () => {},
    onAlarm: { addListener: () => {} }
  },
  extension: { isAllowedIncognitoAccess: (callback) => callback(false) },
  history: { search: async () => [] },
  permissions: { contains: async () => false },
  runtime: {
    id: 'test-extension',
    getManifest: () => ({ content_scripts: [{ matches: ['https://bookmarks.332321.xyz/*'] }] }),
    getURL: (path) => `chrome-extension://test-extension/${path}`,
    onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
    onMessage: { addListener: (fn) => { listeners.message = fn; } },
    onStartup: { addListener: (fn) => { listeners.startup = fn; } }
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
      setAccessLevel: async ({ accessLevel }) => { calls.accessLevel = accessLevel; }
    }
  },
  tabs: {
    create: async ({ url }) => { calls.created.push(url); },
    query: async () => [],
    sendMessage: async () => {},
    onUpdated: { addListener: (fn) => { listeners.updated = fn; } },
    onRemoved: { addListener: () => {} }
  }
};

await import('../extension/background.js');

test('an update opens no tab and asks nothing', async () => {
  await listeners.installed({ reason: 'update' });
  assert.deepEqual(calls.created, [], 'no setup tab on an update');
  assert.equal(calls.titles.includes('Finish setting up collected links'), false, 'and no toolbar demand');
});

test('a first install asks the one question, on the vault origin', async () => {
  await listeners.installed({ reason: 'install' });
  assert.equal(calls.created.length, 1);
  assert.match(calls.created[0], /^https:\/\/bookmarks\.332321\.xyz\/\?collector=installed$/);
  assert.equal(calls.titles.includes('Finish setting up collected links'), true);
});

test('the toolbar opens the vault, and the rows are not readable from a content script', () => {
  assert.equal(calls.accessLevel, 'TRUSTED_CONTEXTS', 'storage.local is closed to content scripts at startup');

  calls.created.length = 0;
  listeners.clicked();
  assert.deepEqual(calls.created, ['https://bookmarks.332321.xyz/'], 'one press opens the vault, with no query');
});

/** Send a message the way Chrome does, and wait for the worker's answer. */
function send(message, sender) {
  return new Promise((resolve) => {
    listeners.message(message, sender, resolve);
  });
}

test("the extension's own import page may ask the worker", async () => {
  const reply = await send(
    { type: 'incognito' },
    {
      id: 'test-extension',
      url: 'chrome-extension://test-extension/import.html',
      origin: 'chrome-extension://test-extension',
      tab: { id: 7, url: 'chrome-extension://test-extension/import.html' }
    }
  );
  assert.deepEqual(reply, { ok: true, allowed: false }, 'an extension page is not refused for having a tab');
});

test('a page on loopback is refused when the manifest does not carry its bridge', async () => {
  const reply = await send(
    { type: 'request' },
    { id: 'test-extension', url: 'http://127.0.0.1/x', origin: 'http://127.0.0.1:3000', tab: { id: 8 } }
  );
  assert.deepEqual(reply, { error: 'refused' });
});
