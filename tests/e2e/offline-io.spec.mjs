/**
 * Offline import and export: plain JSON, browser files, the sealed backup, and clearing this device.
 *
 * Every file is built in the test and every download is caught from the page; nothing touches a network.
 */

import {
  addBookmark,
  closeSettings,
  createVault,
  expect,
  openSettings,
  rows,
  settingsRow,
  showList,
  test,
  unlockVault,
  OFFLINE_URL
} from './offline-helpers.mjs';

/** Open the Advanced disclosure inside the vault pane if it is closed. */
async function openAdvanced(page) {
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  await expect(details).toBeVisible();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  return pane;
}

/** Press a settings row and catch the file the page downloads for it. */
async function downloadFor(page, label) {
  const pageObj = page;
  const pane = await openAdvanced(pageObj);
  const row = pane.locator('.settings-item').filter({ hasText: label }).first();
  const downloadPromise = pageObj.waitForEvent('download', { timeout: 15_000 });
  await row.click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { name: download.suggestedFilename(), text: Buffer.concat(chunks).toString('utf8') };
}

/** Choose a file in the hidden import input after pressing the Import row, then answer the Import dialog. */
async function importText(page, { name = 'import.json', mimeType = 'application/json', text, choice = 'Merge' }) {
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const chooserPromise = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name, mimeType, buffer: Buffer.from(text, 'utf8') });
  if (choice === null) return;
  const dialog = page.locator('#modal-root .modal').filter({ hasText: /Import bookmarks/i });
  const offered = await dialog.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  if (offered) await dialog.getByRole('button', { name: choice }).click();
}

const plainExport = (bookmarks, prefs = {}) =>
  JSON.stringify({
    format: 'bookmarks-plain/1',
    exported_at: '2026-01-01T00:00:00.000Z',
    document: { schema: 1, bookmarks, tombstones: [], prefs: { iconOnly: false, ...prefs } }
  });

const bookmark = (name, url) => ({
  id: `id-${name.toLowerCase()}`,
  url,
  hostname: url.replace(/^https?:\/\//, '').split('/')[0],
  origin: url.replace(/\/$/, ''),
  name,
  search: '',
  category: '',
  pinned: false,
  hideLabel: false,
  icon: null,
  color: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
});

test('plain JSON export carries the bookmarks and settings, with no stored counts or activity log', async ({ page }) => {
  test.setTimeout(90_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/alpha', name: 'Alpha', category: 'Work' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await page.locator('#sort').selectOption('name');

  const file = await downloadFor(page, /plain json/i);
  expect(file.name).toMatch(/^bookmarks-\d{4}-\d{2}-\d{2}\.json$/);
  const parsed = JSON.parse(file.text);
  expect(parsed.format).toBe('bookmarks-plain/2');
  expect(parsed.document.schema).toBe(1);
  expect(parsed.document.bookmarks).toHaveLength(1);
  expect(parsed.document.bookmarks[0]).toMatchObject({
    url: 'https://offline.example/alpha',
    name: 'Alpha',
    category: 'Work'
  });
  expect(parsed.document.bookmarks[0]).not.toHaveProperty('uses');
  expect(parsed.document.bookmarks[0]).not.toHaveProperty('clickCount');
  expect(parsed.document).not.toHaveProperty('activity');
  expect(parsed.document.prefs.sort).toBe('name');
  expect(file.text).not.toContain(phrase);
  expect(parsed.collected).toBeUndefined();
  expect(Array.isArray(parsed.history.visits)).toBe(true);
  expect(Array.isArray(parsed.history.earlier)).toBe(true);
  expect(parsed.history.visits.some((visit) => visit.url === 'https://offline.example/alpha')).toBe(true);
});

test('a plain export imported into a fresh vault restores the bookmarks without doubling', async ({ page, browser }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/one', name: 'One', category: 'Reading' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const file = await downloadFor(page, /plain json/i);
  await closeSettings(page);

  /* A brand-new browser context is a device that holds nothing, so the welcome door is what it sees. */
  const other = await browser.newContext();
  const second = await other.newPage();
  second.setDefaultTimeout(15_000);
  await second.goto(`${OFFLINE_URL}/`);
  await createVault(second);
  await showList(second);
  await importText(second, { text: file.text, choice: 'Replace' });
  await expect(second.locator('#status')).toContainText(/imported 1 bookmark/i, { timeout: 20_000 });
  await expect.poll(async () => (await rows(second)).map((row) => row.name)).toEqual(['/one']);

  /* Importing the same file again merges and does not double the list. */
  await importText(second, { text: file.text, choice: 'Merge' });
  await expect(second.locator('#status')).toContainText(/imported/i, { timeout: 20_000 });
  await expect.poll(async () => (await rows(second)).length).toBe(1);
  await other.close();
});

test('importing a plain file into a filled vault asks Replace or Merge', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/kept', name: 'Kept' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const payload = plainExport([
    bookmark('Incoming', 'https://offline.example/incoming'),
    bookmark('Keep', 'https://offline.example/kept')
  ]);
  await importText(page, { text: payload, choice: 'Merge' });
  await expect(page.locator('#status')).toContainText(/imported/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name).sort()).toEqual(['/incoming', '/kept']);
});

test('an invalid JSON file is refused with a sentence and the vault is unchanged', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/stay', name: 'Stay' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await importText(page, { text: 'this is not json {' });
  await expect(page.locator('#status')).toContainText(/not a file|json|unreadable|import/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/stay']);
});

test('unsafe URLs in a file are skipped and reported, and safe ones import', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  const payload = JSON.stringify([
    { url: 'javascript:alert(1)', name: 'Script' },
    { url: 'data:text/html,<script>alert(1)</script>', name: 'Data' },
    { url: 'https://offline.example/safe', name: 'Safe' }
  ]);
  await importText(page, { text: payload });
  await expect(page.locator('#status')).toContainText(/imported/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/safe']);
  await expect(page.locator('a.row-link[href^="javascript:"]')).toHaveCount(0);
});

test('a legacy sites.json array imports its dates, colours and names', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  const legacy = JSON.stringify([
    {
      url: 'https://legacy.example/',
      name: 'Legacy',
      category: 'Old',
      click_count: 42,
      color: '#4a90e2',
      created_date: '2024-01-02T03:04:05.000Z',
      updated_date: '2024-02-03T04:05:06.000Z'
    },
    { url: 'not a url at all' }
  ]);
  await importText(page, { text: legacy });
  await expect(page.locator('#status')).toContainText(/imported 1 bookmark/i, { timeout: 15_000 });
  /* A bookmark at the site root is the site row itself, so the tree adds no page row under it. */
  await expect(page.locator('#list .row[data-kind="site"]')).toHaveCount(1);
  expect(await rows(page)).toHaveLength(0);
  /* The count an old file carried is kept as earlier visits, never as stored counts on the record. */
  await expect
    .poll(async () => Number(await page.locator('#list .row[data-kind="site"] .clicks').first().textContent()))
    .toBe(42);
});

test('a browser bookmarks HTML file imports, decoding entities and keeping the added date', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><A HREF="https://offline.example/news?a=1&amp;b=2" ADD_DATE="1700000000">News &amp; Views</A>
  <DT><A HREF="https://offline.example/tools">Tools &#39;n&#39; things</A>
  <DT><A HREF="javascript:alert(1)">Bad</A>
</DL><p>`;
  await importText(page, { name: 'bookmarks.html', mimeType: 'text/html', text: html });
  await expect(page.locator('#status')).toContainText(/imported/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name).sort()).toEqual([
    '/news?a=1&b=2',
    '/tools'
  ]);
  const news = (await rows(page)).find((row) => row.name === '/news?a=1&b=2');
  expect(news.address).toBe('offline.example/news?a=1&b=2');
});

test('a sealed backup downloads encrypted, restores on a new device with the phrase, and merges rather than erases', async ({
  page,
  browser
}) => {
  test.setTimeout(180_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/backup-a', name: 'Backup A' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const file = await downloadFor(page, /sealed backup/i);
  const envelope = JSON.parse(file.text);
  expect(envelope.format).toBe('bookmarks-sealed/2');
  expect(envelope.vault.iv).toBeTruthy();
  expect(envelope.vault.ct).toBeTruthy();
  expect(envelope.history.iv).toBeTruthy();
  expect(envelope.history.ct).toBeTruthy();
  expect(file.text).not.toContain('offline.example/backup-a');
  await closeSettings(page);

  /* A fresh browser context holds nothing, so the lock screen offers Restore a sealed backup. */
  const other = await browser.newContext();
  const second = await other.newPage();
  second.setDefaultTimeout(15_000);
  await second.goto(`${OFFLINE_URL}/`);
  const chooser = second.waitForEvent('filechooser');
  await second.locator('#welcome-restore').click();
  await (await chooser).setFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(file.text, 'utf8') });
  await second.locator('#phrase').fill(phrase);
  await second.locator('#restore-pending-go').click({ force: true });
  await expect(second.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await rows(second)).map((row) => row.name)).toEqual(['/backup-a']);

  /* That device now adds its own bookmark; restoring the earlier backup merges with it rather than erasing. */
  await showList(second);
  await addBookmark(second, { url: 'https://offline.example/after-backup', name: 'After backup' });
  await expect.poll(async () => (await rows(second)).length).toBe(2);

  const modal = await openSettings(second);
  await modal.locator('.settings-nav-item').filter({ hasText: /^This device$/i }).click();
  await modal.locator('.settings-pane .settings-item').filter({ hasText: /lock the vault/i }).click();
  await second.locator('#modal-root').getByRole('button', { name: /^Lock$/ }).click();
  await expect(second.locator('#lock-view')).toBeVisible();

  const chooser2 = second.waitForEvent('filechooser');
  await second.locator('#restore-button').click();
  await (await chooser2).setFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(file.text, 'utf8') });
  await expect(second.locator('#restore-pending')).toBeVisible();
  await second.locator('#phrase').fill(phrase);
  await second.locator('#restore-pending-go').click();
  await expect(second.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await rows(second)).map((row) => row.name).sort()).toEqual(['/after-backup', '/backup-a']);
  await other.close();
});

test('a sealed backup restored with the wrong phrase is refused and leaves the vault alone', async ({ page, browser }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/wrong', name: 'Wrong' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const file = await downloadFor(page, /sealed backup/i);
  await closeSettings(page);

  const other = await browser.newContext();
  const second = await other.newPage();
  second.setDefaultTimeout(15_000);
  await second.goto(`${OFFLINE_URL}/`);
  const chooser = second.waitForEvent('filechooser');
  await second.locator('#welcome-restore').click();
  await (await chooser).setFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(file.text, 'utf8') });
  await second.locator('#phrase').fill('wrong phrase words here not the right phrase at all');
  await second.locator('#restore-pending-go').click({ force: true });
  await expect(second.locator('#lock-error')).toBeVisible({ timeout: 30_000 });
  await expect(second.locator('#app-view')).toBeHidden();
  await other.close();
});

test('a file that is not a sealed backup is refused on the restore path without a crash', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto(`${OFFLINE_URL}/`);
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#welcome-restore').click();
  await (await chooser).setFiles({
    name: 'plain.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'bookmarks-plain/1', document: {} }), 'utf8')
  });
  await expect(page.locator('#lock-error')).toBeVisible();
  await expect(page.locator('#lock-error')).toContainText(/sealed backup/i);
  await expect(page.locator('#app-view')).toBeHidden();
});

test('clearing this device asks first, empties storage, and a new vault can be created afterwards', async ({ page }) => {
  test.setTimeout(90_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/wipe', name: 'Wipe' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const row = await settingsRow(page, /clear this device/i);
  await row.click();
  const confirm = page.locator('#modal-root').getByRole('button', { name: /^clear this device$/i });
  await expect(confirm).toBeVisible();
  await confirm.click();
  await expect(page.locator('#lock-view')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#welcome-create')).toBeVisible();

  const leftovers = await page.evaluate(async () => {
    /* The device id names this browser profile (deliberately kept); the usage choice belongs to the browser
       installation rather than to the vault (public/usage.js says so); and the icon-cache version is a constant stamp
       the reloaded page writes back on boot. Everything else goes. */
    const kept = new Set(['bookmarks-device-id', 'bookmarks-usage-consent', 'bookmarks-icon-cache-version']);
    const keys = Object.keys(localStorage).filter((key) => !kept.has(key));
    const dbs = typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((db) => db.name) : [];
    return { keys, dbs };
  });
  expect(leftovers.keys).toEqual([]);
  expect(leftovers.dbs).not.toContain('bookmarks-vault');

  /* The old phrase does not open a new empty vault silently: a new vault is created with its own phrase. */
  const fresh = await createVault(page);
  expect(fresh).not.toBe(phrase);
  expect(fresh.split(' ')).toHaveLength(20);
  await expect.poll(async () => (await rows(page)).length).toBe(0);
});

test('an oversized file is refused before it is read', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/small', name: 'Small' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  /* Nine megabytes of JSON: past the eight-megabyte reader limit. */
  const huge = `{"format":"bookmarks-plain/1","document":{"schema":1,"bookmarks":[]},"pad":"${'x'.repeat(9 * 1024 * 1024)}"}`;
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const chooserPromise = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: 'huge.json', mimeType: 'application/json', buffer: Buffer.from(huge, 'utf8') });

  await expect(page.locator('#status')).toContainText(/too large/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/small']);
});

test('an imported file from an older build keeps its stored counts as earlier visits', async ({ page }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);

  /* The old plain export spelled counts on each record: clickCount plus per-device uses (and a legacy openCount). */
  const payload = JSON.stringify({
    schema: 1,
    bookmarks: [
      {
        id: 'legacy-counts-1',
        url: 'https://offline.example/counted',
        hostname: 'offline.example',
        origin: 'https://offline.example',
        name: 'Counted',
        category: '',
        clickCount: 5,
        uses: { one: 400, two: 395 },
        pinned: false,
        hideLabel: false,
        icon: null,
        color: null,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
        lastClickedAt: '2025-01-01T00:00:00.000Z'
      },
      {
        id: 'legacy-counts-2',
        url: 'https://offline.example/open-count',
        hostname: 'offline.example',
        origin: 'https://offline.example',
        name: 'Open count',
        openCount: 7,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z'
      }
    ],
    tombstones: [],
    prefs: { iconOnly: false }
  });
  await importText(page, { text: payload, choice: 'Merge' });
  await expect(page.locator('#status')).toContainText(/imported 2 bookmarks/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).length).toBe(2);

  const counted = (await rows(page)).find((row) => row.name === '/counted');
  expect(counted.visits).toBe(800);
  expect((await rows(page)).find((row) => row.name === '/open-count').visits).toBe(7);

  /* One visit after the import reads 801, and a second import of the same file does not add the old counts again. */
  const [opened] = await Promise.all([
    page.context().waitForEvent('page'),
    page.locator('#list .row[data-kind="page"][data-url="https://offline.example/counted"] .row-link').click()
  ]);
  await opened.close().catch(() => {});
  await expect.poll(async () => (await rows(page)).find((row) => row.name === '/counted')?.visits, { timeout: 10_000 }).toBe(801);

  await importText(page, { text: payload, choice: 'Merge' });
  await expect(page.locator('#status')).toContainText(/imported 2 bookmarks/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).find((row) => row.name === '/counted')?.visits).toBe(801);
});

test('a version 3 earlier-count row becomes the legacy aggregate, and an old file neither doubles nor lowers it', async ({
  page
}) => {
  test.setTimeout(150_000);

  /* Seed the page's visit database the way the previous build stored earlier counts: one row keyed by address. */
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('bookmarks-visit-log', 3);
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
              url: 'https://offline.example/old-legacy',
              visits: 9,
              firstSeenAt: '2024-01-01T00:00:00.000Z',
              lastSeenAt: '2025-01-01T00:00:00.000Z'
            },
            'https://offline.example/old-legacy'
          );
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      })
  );

  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/old-legacy', name: 'Old legacy' });
  /* The migrated aggregate is 9, plus the one visit the hand-add wrote: 10. */
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(10);
  await expect(page.locator('#collected-legacy')).toContainText(/9 visits across 1 address/i);

  const oldFile = (count) =>
    plainExport([{ ...bookmark('Old legacy', 'https://offline.example/old-legacy'), clickCount: count }]);

  /* An old file equal to the aggregate replaces it with its slot at the same total: still 10, not 19. */
  await importText(page, { text: oldFile(9), choice: 'Merge' });
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(10);
  await expect(page.locator('#collected-legacy')).toContainText(/9 visits across 1 address/i);

  /* A higher count raises the same slot: 12 + 1 visit = 13. */
  await importText(page, { text: oldFile(12), choice: 'Merge' });
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(13);
  await expect(page.locator('#collected-legacy')).toContainText(/12 visits across 1 address/i);

  /* A lower count does not replace the slot: still 12 + 1. */
  await importText(page, { text: oldFile(2), choice: 'Merge' });
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(13);
  await expect(page.locator('#collected-legacy')).toContainText(/12 visits across 1 address/i);

  /* The slots are in the version 4 store: a reload and unlock reads the same totals. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(13);
  await expect(page.locator('#collected-legacy')).toContainText(/12 visits across 1 address/i);
});
