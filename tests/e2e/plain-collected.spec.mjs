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
  closeSettings,
  collectedRows,
  createVault,
  enableCollection,
  expect,
  openSettings,
  recordSite,
  settingsItem,
  test,
  visit
} from './fixtures.mjs';

async function showListView(page) {
  if (/switch to list view/i.test((await page.locator('#view-toggle').getAttribute('aria-label')) ?? '')) {
    await page.locator('#view-toggle').click();
  }
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
}

test('plain JSON exports collected rows and import restores both lists without doubling', async ({ page, context }, testInfo) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/kept', name: 'Kept' });
  await enableCollection(page);
  await recordSite(page, 'addresses');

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
  expect(exported.collected).toHaveLength(1);
  expect(exported.collected[0]).toMatchObject({ url: 'https://e2e.local/restore-me', visits: 2 });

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
    await expect(dialog).toContainText(/also holds 1 collected link/i);
    await dialog.getByRole('button', { name: 'Merge' }).click();
  }

  await importFile();
  await expect(page.locator('#status')).toContainText(/imported 1 bookmarks/i);
  await expect(page.locator('#status')).toContainText(/restored 1 collected link/i, { timeout: 20_000 });
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(1);
  await expect(page.locator('#collected-list .row:not(.row-head)')).toHaveCount(1, { timeout: 30_000 });
  expect((await collectedRows(page))[0]).toMatchObject({ url: 'https://e2e.local/restore-me', visits: 2 });

  await importFile();
  await expect(page.locator('#status')).toContainText(/restored 1 collected link/i, { timeout: 20_000 });
  await expect(page.locator('#collected-list .row:not(.row-head)')).toHaveCount(1, { timeout: 30_000 });
  expect((await collectedRows(page))[0].visits).toBe(2);
});
