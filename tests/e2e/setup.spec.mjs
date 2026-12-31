/**
 * The first install: the extension opens this page, the page asks once, and nothing is counted until it is answered.
 *
 * The extension's own default is off, so the question is the only thing that can turn collection on — which is what
 * makes "install" and "consent" two separate acts instead of one.
 */

import {
  BASE_URL,
  collectedRows,
  createVault,
  expect,
  enableCollection,
  openVault,
  revealPhraseForm,
  test,
  vaultRows,
  visit
} from './fixtures.mjs';

const SETUP = `${BASE_URL}/?collector=installed`;

/** Unlock through the phrase form and leave the collection questions standing: they are what these tests read. */
async function unlockKeepingQuestions(page, phrase) {
  await revealPhraseForm(page);
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
}

/** Answer both collection questions by declining them. */
async function declineCollection(page) {
  const history = page.getByRole('dialog', { name: 'Bring in this browser’s history?' });
  await expect(history).toBeVisible({ timeout: 15_000 });
  await history.getByRole('button', { name: 'Not now' }).click();
  const autoAdd = page.getByRole('dialog', { name: 'Save future visits in this vault?' });
  await expect(autoAdd).toBeVisible();
  await autoAdd.getByRole('button', { name: 'Not now' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

/** The extension's own idea of what it should be doing, read where it keeps it. */
async function extensionPolicy(context) {
  const worker = context.serviceWorkers().find((entry) => entry.url().startsWith('chrome-extension://'));
  if (!worker) return null;
  return worker.evaluate(async () => (await chrome.storage.local.get('policy')).policy ?? null);
}

test('an install link opens the vault and asks before anything is counted', async ({ page }) => {
  const phrase = await createVault(page);

  /* The link is a page load, so the vault is locked again by it; the question waits for the phrase. */
  await page.goto(SETUP);
  await unlockKeepingQuestions(page, phrase);

  await expect(page.getByRole('dialog', { name: 'Bring in this browser’s history?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bring in history' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Not now' })).toBeVisible();

  /* The address bar is cleaned at once: a reload is a page load, and must not ask a second time. */
  expect(page.url()).not.toContain('collector=');
});

test('answering the question turns collection on and asks for the defaults', async ({ page, context }) => {
  const phrase = await createVault(page);

  await page.goto(SETUP);
  await unlockKeepingQuestions(page, phrase);
  await page.getByRole('button', { name: 'Not now' }).click();

  const choice = page.getByRole('dialog', { name: 'Save future visits in this vault?' });
  await expect(choice).toBeVisible();
  await choice.getByRole('button', { name: 'Collect and add to the vault' }).click();
  await expect(choice).toBeHidden();

  /* What the extension now believes, read from its own storage. */
  await expect.poll(async () => (await extensionPolicy(context))?.enabled).toBe(true);

  await visit(context, '/after-setup');
  /* With automatic add on, the visit is promoted to the vault straight away: the bookmark arrives with its derived
     count, and the collected section hides the address the vault now holds. */
  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').length, { timeout: 30_000 }).toBe(1);
  expect((await vaultRows(page)).filter((row) => row.kind === 'page')[0].address).toContain('after-setup');
  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page')[0].uses, { timeout: 30_000 }).toBe(1);
  await expect(page.locator('#collected-list .row:not(.row-head)')).toHaveCount(0, { timeout: 30_000 });
});

test('declining both questions leaves collection off, and nothing is collected', async ({ page, context }) => {
  const phrase = await createVault(page);

  await page.goto(SETUP);
  await unlockKeepingQuestions(page, phrase);
  await declineCollection(page);

  await page.waitForTimeout(1_500);
  expect((await extensionPolicy(context))?.enabled ?? false).toBe(false);

  await visit(context, '/declined');
  await page.waitForTimeout(4_000);
  await expect(page.locator('#collected')).toBeHidden();
});

test('the question waits for a vault, and is asked once there is one', async ({ page }) => {
  /* A device that holds nothing: the setup link lands on the lock screen, and the question is kept for later. */
  await openVault(page);
  await page.goto(SETUP);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('#lock-view')).toBeVisible();

  /* Create the vault by hand, answering nothing: the question opens straight after creation. */
  await page.locator('#welcome-create').click();
  const modal = page.locator('#modal-root');
  const phrase = (await modal.locator('.phrase-line').textContent()).trim();
  await modal.getByRole('button', { name: 'Next' }).click();
  await modal.locator('textarea').fill(phrase);
  await modal.getByRole('button', { name: 'Proceed' }).click();
  await modal.getByRole('checkbox', { name: /I have saved these twenty words/ }).check();
  await modal.getByRole('button', { name: /create vault/i }).click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });

  /* The first-run usage question may come first; answer it, then the collection question is the one named here. */
  const keepPrivate = page.locator('#modal-root').getByRole('button', { name: 'Keep private' });
  if (await keepPrivate.waitFor({ state: 'visible', timeout: 2_000 }).then(() => true).catch(() => false)) {
    await keepPrivate.click();
  }
  await expect(page.getByRole('dialog', { name: 'Bring in this browser’s history?' })).toBeVisible();

  /* Answered while the vault is being created: the creation sheet closes after the question has opened, and that
     stale close must not unfasten the question from the modal state — the button has to dismiss it on its own, not
     only after a reload. */
  await declineCollection(page);

  /* And it is asked once: a reload after answering does not raise it again. */
  await page.reload();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
