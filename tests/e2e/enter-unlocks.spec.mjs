/**
 * Enter in the phrase field submits the unlock form; Shift+Enter still makes a line break.
 *
 * This profile has no extension: its first-run setup would open a tab at the public site and obscure the result.
 */

import { expect, test as base } from '@playwright/test';
import { createVault, launch, openVault } from './fixtures.mjs';

async function lock(page) {
  await page.locator('#lock-button').click();
  await page.getByRole('dialog', { name: 'Lock the vault?' }).getByRole('button', { name: 'Lock' }).click();
  await expect(page.locator('#lock-form')).toBeVisible();
}

const test = base.extend({
  context: async ({}, use) => {
    const browser = await launch({ withExtension: false });
    await use(browser.context);
    await browser.close();
  },
  page: async ({ context }, use) => {
    const page = await openVault(await context.newPage());
    await use(page);
  }
});

test('Enter opens the vault; Shift+Enter keeps a line break', async ({ page }) => {
  const phrase = await createVault(page);
  /* A fresh session can still have the backup offer open; it is not part of this journey. */
  await page.waitForTimeout(500);
  const close = page.locator('#modal-root .modal-close');
  if (await close.count()) await close.click();
  await lock(page);

  /* Capitals and repeated spaces are folded on the way in, as a typed phrase always was. */
  const typed = phrase.toUpperCase().replace(/ /g, '   ');
  await page.locator('#phrase').fill(typed);
  await page.locator('#phrase').press('Enter');
  await expect(page.locator('#app-view')).toBeVisible();

  await lock(page);
  await page.locator('#phrase').fill(phrase);
  await page.locator('#phrase').press('Shift+Enter');
  expect(await page.locator('#phrase').inputValue()).toContain('\n');
  expect(await page.locator('#app-view').isVisible()).toBe(false);
});
