/**
 * The vault itself, without the extension: create, add, find, sort, lock, unlock, and the refusals.
 */

import {
  addBookmark,
  closeSettings,
  createVault,
  expect,
  lockVault,
  openSettings,
  openVault,
  settingsItem,
  test,
  unlockVault,
  vaultRows,
  BASE_URL
} from './fixtures.mjs';

test('a new vault opens on an empty list and says so', async ({ page }) => {
  const phrase = await createVault(page);

  expect(phrase.split(' ')).toHaveLength(20);
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);
  await expect(page.locator('#empty')).toContainText(/nothing here yet/i);
  /* An empty vault leaves the count line blank: the empty state already says there are none. */
  await expect(page.locator('#vault-status')).toHaveText('');
});

test('a bookmark is added, found by search, and is still there after a lock and unlock', async ({ page }) => {
  const phrase = await createVault(page);

  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/beta', name: 'Beta' });
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(2);

  await page.locator('#search').fill('alpha');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await expect(page.locator('#list .row[data-kind="page"] .row-name').first()).toHaveText('/alpha');

  await page.locator('#search').fill('');
  await lockVault(page);
  await unlockVault(page, phrase);
  expect((await vaultRows(page)).filter((row) => row.kind === 'page').map((row) => row.name).sort()).toEqual(['/alpha', '/beta']);
});

test('the same address is refused twice', async ({ page }) => {
  await createVault(page);

  await addBookmark(page, { url: 'https://e2e.local/once', name: 'Once' });
  await addBookmark(page, { url: 'https://e2e.local/once', name: 'Again' });

  await expect(page.locator('#status')).toContainText(/already saved/i);
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
});

test('a wrong phrase does not open the vault', async ({ page }) => {
  await createVault(page);
  await lockVault(page);

  await page.locator('#phrase').fill('wrong words only');
  await page.locator('#unlock-button').click();

  await expect(page.locator('#lock-error')).toBeVisible();
  await expect(page.locator('#app-view')).toBeHidden();
});

test('the pills view is for reading and the list is for editing', async ({ page }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/pill', name: 'Pill' });

  /* Pills first: the controls exist in the markup but the row offers no visible action. */
  await expect(page.locator('#view-toggle')).toHaveAttribute('aria-label', /switch to list view/i);
  await expect(page.locator('#list .row[data-kind="page"] .row-actions').first()).toBeHidden();

  await page.locator('#view-toggle').click();
  await expect(page.locator('#view-toggle')).toHaveAttribute('aria-label', /switch to pills view/i);
  await expect(page.locator('#list .row[data-kind="page"] .row-actions').first()).toBeVisible();
  await expect(page.locator('#list .row-head')).toBeVisible();
});

test('the settings page opens, its panes are reachable, and Back closes it', async ({ page }) => {
  await createVault(page);

  const body = await openSettings(page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Collected links$/i }).click();
  await expect(body.locator('.settings-pane')).toContainText(/collect links on this device/i);
  await expect(await settingsItem(body, /collect links on this device/i)).toBeVisible();
  await closeSettings(page);
});

test('a vault that was never created shows the lock screen on a fresh visit', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/`);
  await expect(page.locator('#lock-view')).toBeVisible();
  await expect(page.locator('#app-view')).toBeHidden();
  await page.close();
});
