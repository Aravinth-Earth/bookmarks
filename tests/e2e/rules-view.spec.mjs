/**
 * Rules are reference material for the list view, not part of the everyday pill wall.
 */

import { createVault, expect, test } from './fixtures.mjs';

test('rules are hidden in pills and start collapsed in the list view', async ({ page }) => {
  await createVault(page);
  /* A fresh extension can open its own setup sheet; it is not part of this test. */
  await page.waitForTimeout(500);
  const close = page.locator('#modal-root .modal-close');
  if (await close.count()) await close.click();

  const rules = page.locator('#rules');
  const list = page.locator('#list');

  if ((await list.getAttribute('data-view')) !== 'pills') await page.locator('#view-toggle').click();
  await expect(list).toHaveAttribute('data-view', 'pills');
  await expect(rules).toBeHidden();

  await page.locator('#view-toggle').click();
  await expect(list).toHaveAttribute('data-view', 'list');
  await expect(rules).toBeVisible();
  await expect(rules).not.toHaveAttribute('open', '');

  await rules.locator('summary').click();
  await expect(rules).toHaveAttribute('open', '');
});
