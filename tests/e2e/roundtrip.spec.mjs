/**
 * One real journey, end to end: a vault is made, a bookmark is added by hand and another comes from the collection,
 * the sealed backup is downloaded, the device is cleared, and the backup is restored with the same phrase.
 *
 * This is the only test that walks the export path, and the only one that proves a cleared device can be brought
 * back — the two things a person cannot check by looking at the screen.
 */

import {
  answerUsageQuestion,
  revealPhraseForm,
  addBookmark,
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

test('a vault, a collected page, a backup, a wiped device, and the same vault back again', async ({ page, context }, testInfo) => {
  const phrase = await createVault(page);

  /* On another site: a kept site now absorbs collected visits to its pages. */
  await addBookmark(page, { url: 'https://hand.example/hand-added', name: 'Hand added' });

  await enableCollection(page);
  await showCollectedAs(page, 'pages');
  await visit(context, '/journey');
  await visit(context, '/journey');
  await expectCollectedCount(page, 1);
  await page.locator('#view-toggle').click();
  await page.locator('#collected-list .row[data-kind="site"] [data-action=collect-site]').first().click();
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(2);

  /* Export: the sealed backup is a download, so it is captured rather than found in a folder. */
  const modal = await openSettings(page);
  const download = page.waitForEvent('download');
  await (await settingsItem(modal, /sealed backup/i)).click();
  const backup = testInfo.outputPath('vault-backup.json');
  await (await download).saveAs(backup);
  await closeSettings(page);

  const before = await vaultRows(page);
  expect(before.filter((row) => row.kind === 'page').map((row) => row.name).sort()).toEqual(['/hand-added', '/journey']);

  /* Wipe the device, which is what someone would do before handing a laptop on. */
  const clearModal = await openSettings(page);
  /* The Sync pane's Delete account description also mentions clearing the device, so name the row itself. */
  await clearModal.locator('.settings-nav-item').filter({ hasText: /^This device$/i }).click();
  await clearModal
    .locator('.settings-pane .settings-item')
    .filter({ hasText: /Clear this device/i })
    .click();
  await page.locator('#modal-root').getByRole('button', { name: /^clear/i }).click();
  await expect(page.locator('#lock-view')).toBeVisible({ timeout: 30_000 });

  /* Restore on the cleared device: choose the backup first, then type the phrase that sealed it. */
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#welcome-restore').click();
  await (await chooser).setFiles(backup);
  await expect(page.locator('#restore-pending')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#restore-pending-go').click();

  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await answerUsageQuestion(page);
  const after = await vaultRows(page);
  expect(after.filter((row) => row.kind === 'page').map((row) => row.name).sort()).toEqual(['/hand-added', '/journey']);
  /* The visits are the extension's, restored from its own buffer: the count arrives as the section re-reads. */
  await expect
    .poll(async () => (await vaultRows(page)).find((row) => row.name === '/journey')?.uses, { timeout: 30_000 })
    .toBe(2);
});
