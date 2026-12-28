/**
 * Offline-flow harness: a local vault served from static files, no API, no extension, no network.
 *
 * Every test gets its own fresh browser context, so storage, IndexedDB and the service worker start clean.
 * These helpers drive the page the way a person does, and assert on the rendered page rather than internals.
 */

import { chromium, expect, test as base } from '@playwright/test';

export const OFFLINE_URL = process.env.E2E_OFFLINE_URL ?? 'http://127.0.0.1:8792';

export const test = base.extend({
  context: async ({}, use) => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      await use(context);
    } finally {
      await browser.close();
    }
  },
  page: async ({ context }, use) => {
    const page = await context.newPage();
    /* A short action timeout: a selector that does not exist fails this test, not the whole file's wall clock. */
    page.setDefaultTimeout(15_000);
    await page.goto(`${OFFLINE_URL}/`);
    await expect(page.locator('#lock-view')).toBeVisible();
    await use(page);
  }
});

export { expect };

/** Close the first-run questions that appear after a vault opens. */
export async function dismissFirstRun(page) {
  for (const name of ['Help improve Bookmarks?', 'Set up collection']) {
    const dialog = page.getByRole('dialog', { name });
    const seen = await dialog.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
    if (!seen) continue;
    const button = dialog.getByRole('button', { name: /Keep private|Skip for now|Close/i }).first();
    if (await button.count()) await button.click();
    await expect(dialog).toBeHidden();
  }
}

/** Create a local vault through the welcome sheet and return its 20-word phrase. */
export async function createVault(page) {
  await page.locator('#welcome-create').click();
  const phraseLine = page.locator('#modal-root .phrase-line');
  await expect(phraseLine).toBeVisible();
  const phrase = (await phraseLine.textContent()).trim();

  await page.locator('#modal-root').getByRole('button', { name: 'Next' }).click();
  await page.locator('#modal-root textarea').fill(phrase);
  await page.locator('#modal-root').getByRole('button', { name: 'Proceed' }).click();
  await page.locator('#modal-root').getByRole('checkbox', { name: /I have saved these twenty words/ }).check();
  await page.locator('#modal-root').getByRole('button', { name: /create vault/i }).click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  return phrase;
}

/** Lock from Settings and confirm the prompt. */
export async function lockVault(page) {
  await openSettings(page);
  await settingsRow(page, /lock the vault/i).then((row) => row.click());
  const confirm = page.locator('#modal-root').getByRole('button', { name: /^Lock$/ });
  const asked = await confirm.waitFor({ state: 'visible', timeout: 2000 }).then(() => true).catch(() => false);
  if (asked) await confirm.click();
  await expect(page.locator('#lock-view')).toBeVisible({ timeout: 30_000 });
}

/** Enter the phrase on the lock screen and wait for the list. */
export async function unlockVault(page, phrase) {
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
}

/** Open Settings and return the settings body. */
export async function openSettings(page) {
  await page.locator('#settings-button').click();
  const body = page.locator('#settings-body');
  await expect(page.locator('#settings-view')).toBeVisible();
  await expect(body.locator('.settings-nav-item').first()).toBeVisible();
  return body;
}

/** Navigate settings to one named pane (Vault, Activity, Collected links, Sync, This device). */
export async function openSettingsPane(page, label) {
  const body = await openSettings(page);
  const nav = body.locator('.settings-nav-item').filter({ hasText: new RegExp(`^${label}$`, 'i') }).first();
  if (await nav.count()) await nav.click();
  return body.locator('.settings-pane');
}

export async function closeSettings(page) {
  if (await page.locator('#settings-view').isVisible()) {
    await page.locator('#settings-back').click();
    await expect(page.locator('#settings-view')).toBeHidden();
  }
}

/** Find a settings row by its visible text in whichever pane holds it. */
export async function settingsRow(page, label) {
  if (!(await page.locator('#settings-view').isVisible())) await openSettings(page);
  const body = page.locator('#settings-body');
  const nav = body.locator('.settings-nav-item');
  const count = await nav.count();
  for (let index = 0; index < count; index += 1) {
    await nav.nth(index).click();
    const pane = body.locator('.settings-pane');
    await expect(pane).toBeVisible();
    const details = pane.locator('details');
    for (let at = 0; at < (await details.count()); at += 1) {
      if ((await details.nth(at).getAttribute('open')) === null) {
        await details.nth(at).locator('summary').click();
      }
    }
    const row = pane.locator('.settings-item').filter({ hasText: label }).first();
    if (await row.count()) return row;
  }
  return body.locator('.settings-item').filter({ hasText: label }).first();
}

/** Ensure the add form is open, then submit one bookmark. */
export async function addBookmark(page, { url, name = '', category = '' } = {}) {
  if (!(await page.locator('#add-form').isVisible())) await page.locator('#add-toggle').click();
  await expect(page.locator('#add-form')).toBeVisible();
  await page.locator('#add-url').fill(url);
  if (name !== '') await page.locator('#add-name').fill(name);
  if (category !== '') await page.locator('#add-category').fill(category);
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
}

/** Read the list rows as the page shows them. */
export async function rows(page) {
  return page
    .locator('#list .row:not(.row-head)')
    .evaluateAll((nodes) =>
      nodes.map((node) => ({
        name: node.querySelector('.row-name')?.textContent?.trim() ?? '',
        address: node.querySelector('.row-host')?.textContent?.trim() ?? '',
        visits: Number(node.querySelector('.clicks')?.textContent ?? '0'),
        category: node.dataset.category ?? '',
        id: node.dataset.id ?? ''
      }))
    );
}

/** Switch to the list view if the pills view is showing. */
export async function showList(page) {
  if ((await page.locator('#list').getAttribute('data-view')) !== 'list') {
    await page.locator('#view-toggle').click();
    await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
  }
}

/** Switch to the pills view if the list view is showing. */
export async function showPills(page) {
  if ((await page.locator('#list').getAttribute('data-view')) !== 'pills') {
    await page.locator('#view-toggle').click();
    await expect(page.locator('#list')).toHaveAttribute('data-view', 'pills');
  }
}

/** The #status line's current text, once it stops changing. */
export async function statusText(page) {
  return (await page.locator('#status').textContent().catch(() => '')) ?? '';
}

/** Seed visits straight into the vault's IndexedDB log, the way prior sessions would have left them. */
export async function seedVisits(page, records) {
  await page.evaluate(async (items) => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('bookmarks-visit-log', 3);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('visits')) db.createObjectStore('visits');
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        if (!db.objectStoreNames.contains('legacy')) db.createObjectStore('legacy');
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('visits', 'readwrite');
        for (const record of items) tx.objectStore('visits').put(record, record.key);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  }, records);
}

export { chromium };
