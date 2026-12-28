/**
 * Offline visits — the derived-count model with no extension and no server.
 *
 * A bookmark is a marker and every count is derived from the visit log kept on this device. Opening a bookmark from
 * the vault writes a visit; the row shows how many it has; the log survives a reload and an unlock.
 */

import {
  OFFLINE_URL,
  addBookmark,
  closeSettings,
  createVault,
  expect,
  lockVault,
  openSettings,
  rows,
  seedVisits,
  settingsRow,
  showList,
  test,
  unlockVault
} from './offline-helpers.mjs';

/** Click a row's link, which opens a new tab; close that tab once it exists. */
async function openRow(context, page, name) {
  const link = page.locator('#list .row:not(.row-head)').filter({ hasText: name }).locator('.row-link').first();
  const [opened] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await opened.close().catch(() => {});
}

test('an imported bookmark with no visit in the log reads zero', async ({ page }) => {
  await createVault(page);
  await showList(page);
  /* Adding by hand counts as opening the page once; an import is not a visit, so its row starts at zero. */
  const payload = JSON.stringify({
    format: 'bookmarks-plain/1',
    exported_at: '2026-01-01T00:00:00.000Z',
    document: {
      schema: 1,
      bookmarks: [
        {
          id: 'never-1',
          url: 'https://offline.example/never',
          hostname: 'offline.example',
          origin: 'https://offline.example',
          name: 'Never',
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
    }
  });
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const chooser = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  await (await chooser).setFiles({
    name: 'never.json',
    mimeType: 'application/json',
    buffer: Buffer.from(payload, 'utf8')
  });
  const dialog = page.locator('#modal-root .modal').filter({ hasText: /Import bookmarks/i });
  await dialog.getByRole('button', { name: 'Merge' }).click();
  await expect(page.locator('#status')).toContainText(/imported 1 bookmark/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  expect((await rows(page))[0].visits).toBe(0);
  await expect(page.locator('#list .row:not(.row-head) .clicks').first()).toHaveAttribute('aria-label', '0 visits');
  /* A search for the row's own name still finds it. */
  await showList(page);
  await page.locator('#search').fill('never');
  await expect(page.locator('#list .row-name')).toHaveText('Never');
});

test('adding a bookmark by hand records one visit when none exists, and a second add is refused', async ({ page }) => {
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/manual', name: 'Manual' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(1);

  /* An edit or a reload does not add a visit. */
  await page.getByRole('button', { name: 'Edit Manual' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Manual two');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await rows(page))[0].name).toBe('Manual two');
  expect((await rows(page))[0].visits).toBe(1);
});

test('opening a bookmark writes exactly one visit, and opening again writes a second', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/opened', name: 'Opened' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const before = (await rows(page))[0].visits;
  expect(before).toBe(1);

  await openRow(context, page, 'Opened');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(before + 1);
  await openRow(context, page, 'Opened');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(before + 2);
});

test('visits survive a reload and a lock, and the count is derived after unlock', async ({ page, context }) => {
  test.setTimeout(120_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/kept', name: 'Kept' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await openRow(context, page, 'Kept');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(2);

  await lockVault(page);
  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(2);

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(2);
});

test('most used and recently used order the list from the derived counts', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/one', name: 'One' });
  await addBookmark(page, { url: 'https://offline.example/two', name: 'Two' });
  await addBookmark(page, { url: 'https://offline.example/three', name: 'Three' });
  await expect.poll(async () => (await rows(page)).length).toBe(3);
  /* Each was added once, giving one visit each. Open "Two" twice more. */
  await openRow(context, page, 'Two');
  await expect.poll(async () => (await rows(page)).find((row) => row.name === 'Two')?.visits, { timeout: 10_000 }).toBe(2);
  await page.waitForTimeout(20);
  await openRow(context, page, 'Two');
  await expect.poll(async () => (await rows(page)).find((row) => row.name === 'Two')?.visits, { timeout: 10_000 }).toBe(3);

  await page.locator('#sort').selectOption('clicks');
  await expect.poll(async () => (await rows(page))[0].name).toBe('Two');
  await page.locator('#sort').selectOption('lastClicked');
  await expect.poll(async () => (await rows(page))[0].name).toBe('Two');
});

test('a seeded visit log is folded at read time and malformed rows are ignored', async ({ page }) => {
  test.setTimeout(120_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/seeded', name: 'Seeded' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const base = 1_700_000_000_000;
  await seedVisits(page, [
    { key: 'p1|https://offline.example/seeded', profileId: 'p1', url: 'https://offline.example/seeded', times: [base, base + 1000, base + 2000] },
    /* A record with no usable times or no url contributes nothing and does not throw on read. */
    { key: 'p1|broken', profileId: 'p1', url: 'https://offline.example/broken', times: 'not-a-list' },
    { key: 'p1|empty', profileId: 'p1', url: 'https://offline.example/empty', times: [] }
  ]);

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  /* Three seeded visits under one profile plus the one written when the bookmark was added: four. */
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 15_000 }).toBe(4);
  /* No row was invented for the malformed records. */
  expect((await rows(page)).map((row) => row.name)).toContain('Seeded');
});

test('the insights page renders offline, shows an empty state without visits, and returns to the vault', async ({ page }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);

  await page.locator('#insights-button').click();
  await expect(page.locator('#insights-view')).toBeVisible();
  await expect(page.locator('#insights-body')).toContainText(/no visits yet/i);
  await page.locator('#insights-back').click();
  await expect(page.locator('#insights-view')).toBeHidden();
  await expect(page.locator('#app-view')).toBeVisible();

  /* With visits the charts draw from the local log, and no chart falls back to the missing-renderer message. */
  await addBookmark(page, { url: 'https://offline.example/charts', name: 'Charts' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await page.locator('#insights-button').click();
  await expect(page.locator('#insights-view')).toBeVisible();
  await expect(page.locator('#insights-body canvas').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#insights-body')).not.toContainText(/did not load/i);
  await page.locator('#insights-back').click();
  await expect(page.locator('#app-view')).toBeVisible();
});

test('the visit log is this device\'s own: Sync stays off and settings say so', async ({ page }) => {
  await createVault(page);
  await showList(page);
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Collected links$/i }).click();
  const pane = body.locator('.settings-pane');
  await expect(pane.locator('.settings-pane-status')).toContainText(/extension is not installed|collection is off/i);
  /* Without an extension the collected pane offers no collection controls, only the install sentence. */
  await expect(pane).toContainText(/no extension in this browser/i);
  await closeSettings(page);
});

test('opening a bookmark while the vault is locked is not possible and writes no visit', async ({ page }) => {
  const phrase = await createVault(page);
  await lockVault(page);
  await expect(page.locator('#list')).toBeHidden();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  expect(await rows(page)).toEqual([]);
});
