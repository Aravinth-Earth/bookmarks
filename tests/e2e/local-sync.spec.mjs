/**
 * Sync against the local server (127.0.0.1:8791, `LOCAL=true`).
 *
 * These run on the loopback Worker rather than the static offline server because they need the real Durable Object:
 * creating an account from the phrase, the first sealed push, a second device loading the copy, and visits crossing
 * as sealed chunks. Run with `npm run test:e2e:local` against a running `npm run local` (port 8791).
 */

import { chromium, expect, test } from '@playwright/test';

import { addBookmark, createVault, dismissFirstRun, lockVault, openSettings, rows, showList, unlockVault } from './offline-helpers.mjs';

const LOCAL = process.env.E2E_LOCAL_URL ?? 'http://127.0.0.1:8791';

/* Only the local-sync config (or a caller naming a LOCAL=true server) runs these: the default e2e run starts a
   server that is invite-only and has no LOCAL mode. */
test.skip(!process.env.E2E_LOCAL_URL, 'needs a LOCAL=true server; run npm run test:e2e:local');

/** A fresh device (its own browser context) on the local vault origin. */
async function device(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(`${LOCAL}/`);
  await expect(page.locator('#lock-view')).toBeVisible();
  return { context, page };
}

/** Create a vault on a device; in local mode that turns sync on and pushes the first copy. */
async function vaultOn(page) {
  const phrase = await createVault(page);
  await showList(page);
  return phrase;
}

/**
 * Wait for the vault to read Synced. The local server's sign-in limiter allows twenty requests a minute from
 * 127.0.0.1, and a run creates an account per test, so a test may sit out one window (60 s) before its push lands.
 */
async function waitSynced(page) {
  await expect(page.locator('#vault-status')).toContainText(/Synced/i, { timeout: 90_000 });
}

/** Watch the API traffic for a page: every request's URL, method and body, and response status. */
function watch(page, sink) {
  page.on('request', (request) => {
    if (!request.url().includes('/api/')) return;
    sink.push({ method: request.method(), url: request.url(), body: request.postData() ?? '' });
  });
  page.on('response', (response) => {
    if (!response.url().includes('/api/')) return;
    sink.push({ method: `${response.request().method()} ->`, url: response.url(), body: '', status: response.status() });
  });
}

test('a new local vault turns sync on and its first push stores the sealed copy', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await device(browser);
  const calls = [];
  watch(page, calls);
  const phrase = await vaultOn(page);
  expect(phrase.split(' ')).toHaveLength(20);

  await addBookmark(page, { url: 'https://local.example/first', name: 'First' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await waitSynced(page);

  const put = calls.find((call) => call.method === 'PUT' && call.url.endsWith('/vault'));
  expect(put, 'the first push happened').toBeTruthy();
  const sent = JSON.parse(put.body);
  /* An argon2id vault carries no PBKDF2 count; the server refuses a zero, and a wrong count opens nothing. */
  expect(sent.iterations).toBeUndefined();
  expect(sent.iv.length).toBe(16);
  expect(sent.ct.length).toBeGreaterThan(100);
  /* The server stores ciphertext: no address or name crosses in the clear. */
  expect(put.body).not.toContain('local.example');
  expect(put.body).not.toContain('First');

  const body = await openSettings(page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Sync$/i }).click();
  await expect(body.locator('.settings-pane')).toContainText(/sync: on/i);
  await context.close();
});

test('a second device loads the sealed copy and receives the first device\'s visits as sealed chunks', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await device(browser);
  const phrase = await vaultOn(a.page);
  await addBookmark(a.page, { url: 'https://local.example/chunked', name: 'Chunked' });
  await expect.poll(async () => (await rows(a.page)).length).toBe(1);
  await waitSynced(a.page);
  /* Let the idle visit sync push the chunk. */
  await a.page.waitForTimeout(11_000);

  const b = await device(browser);
  const bCalls = [];
  watch(b.page, bCalls);
  await b.page.locator('#welcome-open').click();
  await b.page.locator('#phrase').fill(phrase);
  await b.page.locator('#unlock-button').click();

  const chooser = b.page.locator('#modal-root .modal');
  await expect(chooser).toBeVisible({ timeout: 20_000 });
  await chooser.getByRole('button', { name: /load from server/i }).click();
  await expect(b.page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await dismissFirstRun(b.page);
  await showList(b.page);
  await expect.poll(async () => (await rows(b.page)).length, { timeout: 30_000 }).toBe(1);

  /* The count arrives from the first device's sealed visit chunk, not from the vault document. */
  await expect.poll(async () => (await rows(b.page))[0].visits, { timeout: 45_000 }).toBe(1);
  await waitSynced(b.page);

  /* The chunk requests are ciphertext only: no address crosses the wire or comes back in the clear. */
  const chunkCalls = bCalls.filter((call) => call.url.includes('/visits'));
  expect(chunkCalls.some((call) => call.method === 'GET' || call.method === 'POST')).toBe(true);
  for (const call of chunkCalls) expect(call.body ?? '').not.toContain('local.example');
  await a.context.close();
  await b.context.close();
});

test('a visit made on the second device flows back to the first', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await device(browser);
  const phrase = await vaultOn(a.page);
  await addBookmark(a.page, { url: 'https://local.example/roundtrip', name: 'Roundtrip' });
  await expect.poll(async () => (await rows(a.page)).length).toBe(1);
  await waitSynced(a.page);
  await a.page.waitForTimeout(11_000);

  const b = await device(browser);
  await b.page.locator('#welcome-open').click();
  await b.page.locator('#phrase').fill(phrase);
  await b.page.locator('#unlock-button').click();
  const chooser = b.page.locator('#modal-root .modal');
  await expect(chooser).toBeVisible({ timeout: 20_000 });
  await chooser.getByRole('button', { name: /load from server/i }).click();
  await expect(b.page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await dismissFirstRun(b.page);
  await showList(b.page);
  await expect.poll(async () => (await rows(b.page))[0]?.visits, { timeout: 45_000 }).toBe(1);

  /* Open the bookmark on the second device: one visit, written and pushed as a chunk. */
  const [opened] = await Promise.all([
    b.context.waitForEvent('page'),
    b.page.locator('#list .row:not(.row-head) .row-link').first().click()
  ]);
  await opened.close().catch(() => {});
  await expect.poll(async () => (await rows(b.page))[0].visits, { timeout: 15_000 }).toBe(2);
  await b.page.waitForTimeout(11_000);

  /* The first device polls every ten seconds; its row climbs to two without a reload. */
  await a.page.bringToFront();
  await expect.poll(async () => (await rows(a.page))[0].visits, { timeout: 60_000 }).toBe(2);
  await a.context.close();
  await b.context.close();
});

test('turning sync off on the loaded device keeps the local vault and its visits', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await device(browser);
  const phrase = await vaultOn(a.page);
  await addBookmark(a.page, { url: 'https://local.example/solo', name: 'Solo' });
  await expect.poll(async () => (await rows(a.page)).length).toBe(1);
  await waitSynced(a.page);

  const b = await device(browser);
  await b.page.locator('#welcome-open').click();
  await b.page.locator('#phrase').fill(phrase);
  await b.page.locator('#unlock-button').click();
  const chooser = b.page.locator('#modal-root .modal');
  await expect(chooser).toBeVisible({ timeout: 20_000 });
  await chooser.getByRole('button', { name: /load from server/i }).click();
  await expect(b.page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await dismissFirstRun(b.page);
  await showList(b.page);
  await expect.poll(async () => (await rows(b.page)).length, { timeout: 30_000 }).toBe(1);

  const body = await openSettings(b.page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Sync$/i }).click();
  const pane = body.locator('.settings-pane');
  await pane.locator('.settings-item').filter({ hasText: /sync: on/i }).first().click();
  await expect(pane).toContainText(/sync: off/i, { timeout: 20_000 });

  /* The list and its derived count stay; no reload is needed. */
  await b.page.locator('#settings-back').click();
  await expect(b.page.locator('#list .row:not(.row-head)')).toHaveCount(1);
  expect((await rows(b.page))[0].name).toBe('Solo');
  await a.context.close();
  await b.context.close();
});

test('earlier counts travel as sealed chunks and add across profiles without doubling', async ({ browser }) => {
  test.setTimeout(300_000);
  const a = await device(browser);
  const phrase = await vaultOn(a.page);

  /* Device A: one old aggregate count for the bookmark's address, then a hand-add that writes one visit. */
  await a.page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('bookmarks-visit-log', 4);
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const name of ['visits', 'meta', 'legacy']) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('legacy', 'readwrite');
          tx.objectStore('legacy').put(
            {
              url: 'https://local.example/earlier',
              source: 'legacy',
              visits: 5,
              firstSeenAt: '2024-01-01T00:00:00.000Z',
              lastSeenAt: '2025-01-01T00:00:00.000Z'
            },
            'https://local.example/earlier\u0000legacy'
          );
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      })
  );
  await addBookmark(a.page, { url: 'https://local.example/earlier', name: 'Earlier' });
  await expect.poll(async () => (await rows(a.page))[0]?.visits, { timeout: 30_000 }).toBe(6);
  await waitSynced(a.page);
  /* The visit and earlier chunks reach the server on the idle/batch timer. */
  await a.page.waitForTimeout(12_000);
  expect((await rows(a.page))[0].visits).toBe(6, 'a device never echoes its own earlier rows back into a second copy');

  /* Device B loads the vault, its visits and the earlier counts from the server. */
  const b = await device(browser);
  await b.page.locator('#welcome-open').click();
  await b.page.locator('#phrase').fill(phrase);
  await b.page.locator('#unlock-button').click();
  const chooser = b.page.locator('#modal-root .modal');
  await expect(chooser).toBeVisible({ timeout: 20_000 });
  await chooser.getByRole('button', { name: /load from server/i }).click();
  await expect(b.page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await dismissFirstRun(b.page);
  await showList(b.page);
  await expect.poll(async () => (await rows(b.page))[0]?.visits, { timeout: 60_000 }).toBe(6);
  await waitSynced(b.page);

  /* Device B's own extension-side earlier count is a separate source: the two totals add on both devices. */
  await b.page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('bookmarks-visit-log', 4);
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const name of ['visits', 'meta', 'legacy']) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('legacy', 'readwrite');
          tx.objectStore('legacy').put(
            {
              url: 'https://local.example/earlier',
              source: 'ext:b-device',
              visits: 4,
              firstSeenAt: '2024-06-01T00:00:00.000Z',
              lastSeenAt: '2025-06-01T00:00:00.000Z'
            },
            'https://local.example/earlier\u0000ext:b-device'
          );
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      })
  );

  /* One visit plus the 5 aggregate plus B's 4 = 10 on both devices, and polling again changes nothing. */
  await expect.poll(async () => (await rows(b.page))[0]?.visits, { timeout: 60_000 }).toBe(10);
  await expect.poll(async () => (await rows(a.page))[0]?.visits, { timeout: 90_000 }).toBe(10);
  await a.page.waitForTimeout(12_000);
  expect((await rows(a.page))[0].visits).toBe(10);
  expect((await rows(b.page))[0].visits).toBe(10);
  await a.context.close();
  await b.context.close();
});
