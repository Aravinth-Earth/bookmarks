/**
 * Plain JSON keeps both lists.
 *
 * The vault's export is the one file a person keeps, so it carries the collected rows beside the bookmarks and
 * importing it puts each half back where it came from. This drives the real extension and the real page: export,
 * clear both lists, import, and check the counts were restored without doubling on a second import.
 */

import { readFileSync } from 'node:fs';

import {
  addBookmark,
  collectedRows,
  createVault,
  expect,
  test,
  visit
} from './fixtures.mjs';

async function openSettings(page) {
  const settings = page.locator('#settings-view');
  if (await settings.isVisible()) return settings;
  await page.locator('#settings-button').click();
  await expect(settings.locator('.settings-nav-item, .settings-list').first()).toBeVisible();
  return settings;
}

async function settingsItem(settings, label) {
  const matches = () => settings.locator('.settings-item').filter({ hasText: label });
  const reveal = async (item) => {
    if (await item.isVisible()) return item;
    const summary = item.locator('xpath=ancestor::details[1]/summary');
    if (await summary.count()) await summary.first().click();
    return item;
  };
  if (await matches().count()) return reveal(matches().first());
  const panes = settings.locator('.settings-nav-item');
  for (let index = 0; index < (await panes.count()); index += 1) {
    await panes.nth(index).click();
    if (await matches().count()) return reveal(matches().first());
  }
  return matches().first();
}

async function closeSettings(page) {
  const view = page.locator('#settings-view');
  for (let press = 0; press < 2 && (await view.isVisible()); press += 1) {
    await page.keyboard.press('Escape');
  }
  await expect(view).toBeHidden();
}

async function enableCollection(page) {
  const settings = await openSettings(page);
  await (await settingsItem(settings, /collect links on this device/i)).click();
  await closeSettings(page);
}

async function showListView(page) {
  if (/switch to list view/i.test((await page.locator('#view-toggle').getAttribute('aria-label')) ?? '')) {
    await page.locator('#view-toggle').click();
  }
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
}

test('plain JSON exports collected rows and import restores both lists without doubling', async ({ page, context }, testInfo) => {
  await createVault(page);
  /* A first vault may ask the one-time usage question before the page is usable. */
  const keepPrivate = page.locator('#modal-root').getByRole('button', { name: 'Keep private' });
  const asked = await keepPrivate
    .waitFor({ state: 'visible', timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  if (asked) await keepPrivate.click();

  /* A bookmark on another site, so the e2e.local visits stay in Collected long enough to export. */
  await addBookmark(page, { url: 'https://saved.example/kept', name: 'Kept' });
  await enableCollection(page);

  await visit(context, '/restore-me');
  await visit(context, '/restore-me');
  await expect(page.locator('#collected-count')).toContainText(/1 address . 2 visits/, { timeout: 30_000 });

  const settings = await openSettings(page);
  const downloading = page.waitForEvent('download');
  await (await settingsItem(settings, /^plain json/i)).click();
  const file = testInfo.outputPath('plain-with-collected.json');
  await (await downloading).saveAs(file);

  const exported = JSON.parse(readFileSync(file, 'utf8'));
  expect(exported.document.bookmarks.map((bookmark) => bookmark.name)).toContain('Kept');
  /* The backup carries visits, not counts: one row per visit with its address and time. */
  expect(exported.format).toBe('bookmarks-plain/2');
  const exportedVisits = [...exported.history.visits, ...exported.history.extension.visits];
  expect(exportedVisits.filter((visit) => visit.url === 'https://e2e.local/restore-me')).toHaveLength(2);
  for (const visit of exportedVisits.filter((row) => row.url === 'https://e2e.local/restore-me')) {
    expect(visit).toMatchObject({ url: 'https://e2e.local/restore-me' });
    expect(Number.isFinite(visit.visitedMs)).toBe(true);
  }

  await (await settingsItem(settings, /clear collected links/i)).click();
  await page.getByRole('dialog', { name: 'Clear what was collected?' }).getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('#collected-list .row:not(.row-head)')).toHaveCount(0, { timeout: 20_000 });
  await closeSettings(page);

  await showListView(page);
  await page.getByRole('button', { name: 'Delete Kept' }).click();
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);

  async function importFile() {
    const panel = await openSettings(page);
    const choosing = page.waitForEvent('filechooser');
    await (await settingsItem(panel, /^a json or html file/i)).click();
    await (await choosing).setFiles(file);
    const dialog = page.getByRole('dialog', { name: 'Import bookmarks' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/holds 1 bookmark/i);
    await expect(dialog).toContainText(/also holds 3 collected visits/i);
    await dialog.getByRole('button', { name: 'Merge' }).click();
  }


  await importFile();
  await expect(page.locator('#status')).toContainText(/imported 1 bookmark/i);
  await expect(page.locator('#status')).toContainText(/restored 2 collected links/i, { timeout: 20_000 });
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await expect(page.locator('#collected-list .row[data-kind="page"]')).toHaveCount(1, { timeout: 30_000 });
  const restored = (await collectedRows(page)).find((row) => row.kind === 'page');
  expect(restored).toMatchObject({ url: 'https://e2e.local/restore-me', visits: 2 });

  /* A second import of the same file finds its visits already here and does not double them. */
  await importFile();
  await expect(page.locator('#status')).toContainText(/already here/i, { timeout: 20_000 });
  await expect(page.locator('#collected-list .row[data-kind="page"]')).toHaveCount(1, { timeout: 30_000 });
  expect((await collectedRows(page)).find((row) => row.kind === 'page').visits).toBe(2);
});
