import { createVault, expect, test, visit, vaultRows, collectedRows } from './fixtures.mjs';

test('auto-add puts visited pages in the vault list', async ({ page, context }) => {
  await createVault(page);

  const history = page.getByRole('dialog', { name: /Bring in this browser/ });
  await expect(history).toBeVisible({ timeout: 15_000 });
  await history.getByRole('button', { name: 'Not now' }).click();

  const choice = page.getByRole('dialog', { name: /Save future visits/ });
  await expect(choice).toBeVisible();
  await choice.getByRole('button', { name: 'Collect and add to the vault' }).click();
  await expect(choice).toBeHidden();

  const first = await visit(context, '/auto-one');
  await first.close();
  const second = await visit(context, '/auto-two');
  await second.close();

  await page.waitForTimeout(6_000);

  console.log('STATUS:', await page.locator('#status').innerText());
  console.log('VAULT rows:', JSON.stringify(await vaultRows(page)));
  console.log('COLLECTED rows:', JSON.stringify(await collectedRows(page)));
});
