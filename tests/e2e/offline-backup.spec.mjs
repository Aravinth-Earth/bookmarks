/**
 * Profile backups carry both halves of what a person would lose: the vault, and the collected history that lives
 * beside it — the page's visit log and its earlier counted rows. Both formats are driven end to end: download from
 * Settings, restore on a fresh browser context, and check nothing doubles on a second import.
 */

import {
  OFFLINE_URL,
  addBookmark,
  closeSettings,
  createVault,
  expect,
  openSettings,
  rows,
  showList,
  test
} from './offline-helpers.mjs';

async function downloadFromAdvanced(page, label) {
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const downloadPromise = page.waitForEvent('download', { timeout: 15_000 });
  await pane.locator('.settings-item').filter({ hasText: label }).first().click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { name: download.suggestedFilename(), text: Buffer.concat(chunks).toString('utf8') };
}

async function importFile(page, { name = 'backup.json', text, choice = 'Merge' }) {
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const chooser = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  await (await chooser).setFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
  const dialog = page.locator('#modal-root .modal').filter({ hasText: /Import bookmarks/i });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: choice }).click();
}

async function seedEarlierRow(page, row) {
  await page.evaluate(async (entry) => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('bookmarks-visit-log');
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('visits')) db.createObjectStore('visits');
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        if (!db.objectStoreNames.contains('legacy')) db.createObjectStore('legacy');
      };
      request.onsuccess = () => {
        const db = request.result;
        const source = typeof entry.source === 'string' && entry.source !== '' ? entry.source : 'legacy';
        const tx = db.transaction('legacy', 'readwrite');
        tx.objectStore('legacy').put({ ...entry, source }, `${entry.url}\u0000${source}`);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  }, row);
}

async function openRowAndWait(context, page, name) {
  const link = page.locator('#list .row:not(.row-head)').filter({ hasText: name }).locator('.row-link').first();
  const [opened] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await opened.close().catch(() => {});
}

test('a plain backup carries the vault, the visit log and the earlier counts, and import restores them', async ({
  page,
  browser,
  context
}) => {
  test.setTimeout(150_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/backed', name: 'Backed' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await openRowAndWait(context, page, '/backed');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 15_000 }).toBe(2);

  await seedEarlierRow(page, {
    url: 'https://offline.example/earlier',
    visits: 7,
    firstSeenAt: '2024-01-01T00:00:00.000Z',
    lastSeenAt: '2025-01-01T00:00:00.000Z'
  });

  const file = await downloadFromAdvanced(page, /plain json/i);
  const parsed = JSON.parse(file.text);
  expect(parsed.format).toBe('bookmarks-plain/2');
  expect(parsed.history.visits.filter((visit) => visit.url === 'https://offline.example/backed')).toHaveLength(2);
  expect(parsed.history.earlier).toEqual([
    {
      url: 'https://offline.example/earlier',
      source: 'legacy',
      visits: 7,
      firstSeenAt: '2024-01-01T00:00:00.000Z',
      lastSeenAt: '2025-01-01T00:00:00.000Z'
    }
  ]);
  await closeSettings(page);

  /* A fresh browser profile restores the vault and both halves of the history from that one file. */
  const other = await browser.newContext();
  const second = await other.newPage();
  second.setDefaultTimeout(20_000);
  await second.goto(`${OFFLINE_URL}/`);
  await createVault(second);
  await showList(second);
  await importFile(second, { name: file.name, text: file.text, choice: 'Merge' });
  await expect(second.locator('#status')).toContainText(/imported 1 bookmark/i, { timeout: 20_000 });
  await showList(second);
  await expect.poll(async () => (await rows(second)).find((row) => row.name === '/backed')?.visits).toBe(2);
  await expect(second.locator('#collected-legacy')).toContainText(/7 visits across 1 address/i);

  /* Importing the same file again does not double the visits or raise the earlier count. */
  await importFile(second, { name: file.name, text: file.text, choice: 'Merge' });
  await expect(second.locator('#status')).toContainText(/already here/i, { timeout: 20_000 });
  expect((await rows(second)).find((row) => row.name === '/backed')?.visits).toBe(2);
  await expect(second.locator('#collected-legacy')).toContainText(/7 visits across 1 address/i);
  await other.close();
});

test('a sealed backup carries the collected history in its own sealed box and restores both', async ({
  page,
  browser,
  context
}) => {
  test.setTimeout(180_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/sealed-history', name: 'Sealed history' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await openRowAndWait(context, page, '/sealed-history');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 15_000 }).toBe(2);
  await seedEarlierRow(page, { url: 'https://offline.example/old-count', visits: 9 });

  const file = await downloadFromAdvanced(page, /sealed backup/i);
  const envelope = JSON.parse(file.text);
  expect(envelope.format).toBe('bookmarks-sealed/2');
  expect(envelope.vault.iv).toBeTruthy();
  expect(envelope.vault.ct).toBeTruthy();
  expect(envelope.history.iv).toBeTruthy();
  expect(envelope.history.ct).toBeTruthy();
  expect(file.text).not.toContain('offline.example/sealed-history');
  expect(file.text).not.toContain('offline.example/old-count');
  await closeSettings(page);

  const other = await browser.newContext();
  const second = await other.newPage();
  second.setDefaultTimeout(20_000);
  await second.goto(`${OFFLINE_URL}/`);
  const chooser = second.waitForEvent('filechooser');
  await second.locator('#welcome-restore').click();
  await (await chooser).setFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(file.text, 'utf8') });
  await second.locator('#phrase').fill(phrase);
  await second.locator('#restore-pending-go').click({ force: true });
  await expect(second.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await showList(second);
  await expect.poll(async () => (await rows(second)).find((row) => row.name === '/sealed-history')?.visits).toBe(2);
  await expect(second.locator('#collected-legacy')).toContainText(/9 visits across 1 address/i);
  await other.close();
});

test('a backup with extension rows restores them into the page stores when no extension is installed', async ({
  page
}) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  const payload = {
    format: 'bookmarks-plain/2',
    exported_at: '2026-01-01T00:00:00.000Z',
    document: {
      schema: 1,
      bookmarks: [
        {
          id: 'ext-visit-1',
          url: 'https://offline.example/ext-visit',
          hostname: 'offline.example',
          origin: 'https://offline.example',
          name: 'Ext visit',
          search: '',
          category: '',
          pinned: false,
          hideLabel: false,
          icon: null,
          color: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      tombstones: [],
      prefs: { iconOnly: false }
    },
    history: {
      visits: [],
      earlier: [],
      extension: {
        visits: [{ url: 'https://offline.example/ext-visit', visitedMs: 1_700_000_000_000, profileId: 'other' }],
        earlier: [
          {
            url: 'https://offline.example/ext-old',
            source: 'ext:other',
            visits: 4,
            firstSeenAt: '2024-01-01T00:00:00.000Z',
            lastSeenAt: '2025-01-01T00:00:00.000Z'
          }
        ]
      }
    }
  };
  await importFile(page, { name: 'ext.json', text: JSON.stringify(payload), choice: 'Merge' });
  await expect(page.locator('#status')).toContainText(/imported 1 bookmark/i, { timeout: 20_000 });
  await showList(page);
  await expect.poll(async () => (await rows(page)).find((row) => row.name === '/ext-visit')?.visits).toBe(1);
  await expect(page.locator('#collected-legacy')).toContainText(/4 visits across 1 address/i);

  await importFile(page, { name: 'ext.json', text: JSON.stringify(payload), choice: 'Merge' });
  await expect(page.locator('#status')).toContainText(/already here/i, { timeout: 20_000 });
  expect((await rows(page)).find((row) => row.name === '/ext-visit')?.visits).toBe(1);
  await expect(page.locator('#collected-legacy')).toContainText(/4 visits across 1 address/i);
});
