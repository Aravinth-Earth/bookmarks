/**
 * The collection: what the extension records, what the section shows, and every way a visit leaves it.
 *
 * Each test starts from a fresh profile, so the extension's storage is empty and the visits are its own. The
 * default view groups site → host → page; tests that count one row per address choose the flat rollup first.
 */

import {
  addBookmark,
  chooseSetting,
  closeSettings,
  collectedRows,
  createVault,
  enableCollection,
  expect,
  expectCollectedCount,
  openSettings,
  settingsItem,
  showCollectedAs,
  test,
  vaultRows,
  visit
} from './fixtures.mjs';

test('nothing is collected until the vault turns it on', async ({ page, context }) => {
  await createVault(page);

  await visit(context, '/while-off');
  await page.waitForTimeout(3_000);

  await expect(page.locator('#collected')).toBeHidden();
  await expect(page.locator('#collected-list .row')).toHaveCount(0);
});

test('a page opened in the browser is grouped into its site, host and page by default', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  /* The default fold nests site, host and the page that was opened. */
  await showCollectedAs(page, 'pages');

  await visit(context, '/first');
  await expect(page.locator('#collected-count')).toContainText(/1 address . 1 visit/, { timeout: 30_000 });

  const rows = await collectedRows(page);
  /* A direct page of the site sits right under its site row: the bare host is no longer a separate row. */
  expect(rows.map((row) => [row.depth, row.url])).toEqual([
    [0, 'https://e2e.local/'],
    [1, 'https://e2e.local/first']
  ]);
  /* Pages view: the site pill counts the homepage (none visited here); the page row its own visits. */
  expect(rows[0].visits).toBe(0);
  expect(rows[1].visits).toBe(1);
});

test('every page is one row when the rollup says so, and opening it again raises its count', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');

  await visit(context, '/again');
  await expectCollectedCount(page, 1);

  await visit(context, '/again');
  await visit(context, '/again');

  await expect(page.locator('#collected-count')).toContainText(/1 address . 3 visits/, { timeout: 30_000 });
  expect((await collectedRows(page)).find((row) => row.kind === 'page').visits).toBe(3);
});

test('a page added to the vault leaves the section and keeps its visits', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');

  await visit(context, '/keep');
  await visit(context, '/keep');
  await expectCollectedCount(page, 1);

  await page.locator('#view-toggle').click();
  /* Add lives on the site row and brings every collected address of the site in. */
  await page.locator('#collected-list .row[data-kind="site"] [data-action=collect-site]').first().click();

  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await expect(page.locator('#collected')).toBeHidden({ timeout: 20_000 });

  const bookmark = (await vaultRows(page)).find((row) => row.kind === 'page');
  expect(bookmark.name).toBe('/keep');
  expect(bookmark.uses).toBe(2);
});

test('a bookmark opened in the browser raises its own count', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');

  await visit(context, '/mirror');
  await expectCollectedCount(page, 1);
  await page.locator('#view-toggle').click();
  await page.locator('#collected-list .row[data-kind="site"] [data-action=collect-site]').first().click();
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  expect((await vaultRows(page)).find((row) => row.kind === 'page').uses).toBe(1);

  /* The address is opened again in the browser, not in the vault: the count must follow. */
  await visit(context, '/mirror');
  await expect
    .poll(async () => (await vaultRows(page)).find((row) => row.kind === 'page').uses, { timeout: 30_000 })
    .toBe(2);
});

test('a batch of collected rows is added in one action', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');

  await visit(context, '/batch-one');
  await visit(context, '/batch-two');
  await visit(context, '/batch-three');
  await expectCollectedCount(page, 3);

  await page.locator('#view-toggle').click();
  /* Pick the three address rows by hand: the parent rows share the site root address, so select-all cannot name
     three distinct pages. */
  for (const slug of ['batch-one', 'batch-two', 'batch-three']) {
    await page.locator(`#collected-list .row[data-kind="page"][data-url="https://e2e.local/${slug}"] [data-pick]`).check();
  }
  await expect(page.locator('#collected-bar-count')).toHaveText(/3 of 3 selected/);
  await page.locator('#collected-add').click();

  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(3);
  await expect(page.locator('#status')).toContainText(/added 3 links/i);
});

test('dismissing a row removes it and leaves the vault alone', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');

  await visit(context, '/dismiss-me');
  await expectCollectedCount(page, 1);

  await page.locator('#view-toggle').click();
  await page.locator('#collected-list .row[data-kind="page"] [data-pick]').first().check();
  await page.locator('#collected-dismiss').click();

  /* Dismissing is irreversible, so it asks once. */
  const confirm = page.getByRole('dialog', { name: /Dismiss this collected link/ });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Dismiss' }).click();

  await expect(page.locator('#collected')).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);
});

test('the grouped view nests site, host and page, and the rollup switches without losing visits', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);

  await visit(context, '/ruled-a');
  await visit(context, '/ruled-b');
  await visit(context, '/ruled-c');
  await expect(page.locator('#collected-count')).toContainText(/3 addresses . 3 visits/, { timeout: 30_000 });

  const grouped = await collectedRows(page);
  expect(grouped[0].url).toBe('https://e2e.local/');
  expect(grouped.filter((row) => row.kind === 'page').reduce((sum, row) => sum + row.visits, 0)).toBe(3);
  expect(grouped.filter((row) => row.kind === 'page').length).toBe(3);

  await showCollectedAs(page, 'domains');
  await expectCollectedCount(page, 1);
  expect((await collectedRows(page))[0].visits).toBe(3);

  await showCollectedAs(page, 'hosts');
  await expectCollectedCount(page, 1);

  await showCollectedAs(page, 'pages');
  await expectCollectedCount(page, 3);
});

test('the insights page draws the visits as charts and returns to the vault', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);

  await visit(context, '/insight-one');
  await visit(context, '/insight-two');
  await expect(page.locator('#collected-count')).toContainText(/2 addresses . 2 visits/, { timeout: 30_000 });

  /* Insights are a page of their own, opened from the toolbar, drawn with charts on this device. */
  await page.locator('#insights-button').click();
  await expect(page.locator('#insights-view')).toBeVisible();
  await expect(page.locator('#insights-view canvas').first()).toBeVisible();
  await expect(page.locator('#insights-view')).toContainText(/visits this week/);
  await page.locator('#insights-back').click();
  await expect(page.locator('#app-view')).toBeVisible();
});

test('turning collection back on fills the section without a reload', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');

  await visit(context, '/kept-while-off');
  await expectCollectedCount(page, 1);

  /* Off: the addresses stay in the browser but the section goes, which is what makes them look lost. */
  const off = await openSettings(page);
  await (await settingsItem(off, /collection: on|collect links on this device/i)).click();
  await closeSettings(page);
  await expect(page.locator('#collected')).toBeHidden({ timeout: 20_000 });

  /* On again, with no reload: the list comes back on its own. */
  const on = await openSettings(page);
  await (await settingsItem(on, /collect links on this device/i)).click();
  await closeSettings(page);
  await expectCollectedCount(page, 1);
});

test('clearing removes what was collected and keeps the vault', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');
  /* A bookmark on another site: a kept site absorbs its own collected visits now. */
  await addBookmark(page, { url: 'https://saved.example/saved', name: 'Saved' });

  await visit(context, '/cleared');
  await expectCollectedCount(page, 1);

  const modal = await openSettings(page);
  await (await settingsItem(modal, /clear collected links/i)).click();
  await page.locator('#modal-root').getByRole('button', { name: /^clear$/i }).click();

  await expect(page.locator('#collected')).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
});

