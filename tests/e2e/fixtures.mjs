/**
 * The harness: one browser profile with the extension in it, one mock site, and the few actions every test needs.
 *
 * The mock site is intercepted by Playwright rather than fetched, so a test that says "three pages of one host" does
 * not depend on a network, a port, or a server somebody has to remember to start.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, expect, test as base } from '@playwright/test';

import { buildDevExtension } from '../../scripts/dev-extension.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The extension that lives beside this test, never an absolute path from the machine it was written on. */
export const EXTENSION_DIR = path.resolve(here, '..', '..', 'extension');

export const BASE_URL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${process.env.E2E_PORT ?? 8899}`;
export const SITE = 'https://e2e.local';

/** A profile in the system temp directory, deleted when the test ends. */
export function profileDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bookmarks-e2e-'));
}

/**
 * Turn sync on through the sheet.
 *
 * The phrase is only asked for when this page does not already hold it: a vault created in this session has it, so the
 * prompt is a question that may not be asked — both cases have to work, and this waits for whichever happens.
 */
async function localInvite(page) {
  if (process.env.E2E_BASE_URL) return process.env.E2E_INVITE ?? '';
  const response = await page.request.post(`${BASE_URL}/api/e2e/invite`);
  if (!response.ok()) throw new Error(`invite mint failed: ${response.status()}`);
  return (await response.json()).code;
}

export async function turnOnSync(page, phrase, { invite: fillInvite = true } = {}) {
  const modal = await openSettings(page);
  await (await settingsItem(modal, /^Sync: off/)).click();

  const prompt = page.locator('#modal-root .phrase-input');
  const asked = await prompt
    .waitFor({ state: 'visible', timeout: 3000 })
    .then(() => true)
    .catch(() => false);

  if (asked) {
    await prompt.fill(phrase);
    await page.locator('#modal-root').getByRole('button', { name: 'Turn on sync' }).click();
  }

  /* Creation is invite-only. The local harness mints one through its E2E-only route; a remote
     target can supply E2E_INVITE or it must already have an account. A test that examines the
     question itself passes `invite: false` and leaves the field as the app drew it. */
  if (!fillInvite) return;
  const invite = page.locator('#invite-code');
  const askedInvite = await invite
    .waitFor({ state: 'visible', timeout: 5000 })
    .then(() => true)
    .catch(() => false);

  if (askedInvite) {
    const code = await localInvite(page);
    if (!code) throw new Error('the server asked for an invite code and none was supplied');
    await invite.fill(code);
    await page.getByRole('button', { name: 'Use this code' }).click();
  }
}

/* ------------------------------------------------------------- the limiter, waited out */

/** The reading the status line carries when the server's limiter, not the account cap, said no. */
export const THROTTLED_LABEL = 'Not now';

/**
 * The longest a test will wait for one limiter window. The sign-in limiter counts a minute
 * (`SIGNIN_LIMIT` in wrangler.toml), so a wait past this is not a window closing — it is a stuck
 * page, and the test should fail rather than hang.
 */
const MAX_THROTTLE_WAIT_MS = 65_000;

/**
 * The status line's settled reading, or '' if it never settles.
 *
 * Two readings are in flight rather than answers — "Signing in…" and "Creating the account…" —
 * and both end in an ellipsis; every reading the page comes to rest on is plain text. Waiting for
 * *a* plain reading rather than for a particular one is what lets this serve a success, an invite
 * question and a refusal alike, instead of sitting out its timeout on the two that are not
 * "Synced".
 */
async function settledStatus(page, timeout = 25_000) {
  const status = page.locator('#vault-status');
  const deadline = Date.now() + timeout;

  for (;;) {
    const reading = ((await status.textContent().catch(() => '')) ?? '').trim();
    if (reading !== '' && !reading.endsWith('…')) return reading;
    if (Date.now() >= deadline) return '';
    await page.waitForTimeout(250);
  }
}

/**
 * Turn sync on, and wait out a limiter instead of failing on it.
 *
 * A test file creates several vaults inside one minute, which is exactly what the sign-in limiter
 * is for: the third creation can be answered 429 with `{error:"rate_limited"}`. That refusal wrote
 * nothing, so the only correct response is the one a person would give — wait the period the
 * server named, then press once more. Anything else marks a legitimate sequence as a broken build.
 *
 * Only the throttle is waited out. A full server, a wrong phrase and a server that wants a code
 * are answers rather than delays, and retrying them would be the suite arguing with the page.
 */
export async function turnOnSyncPatiently(page, phrase, options = {}) {
  await turnOnSync(page, phrase, options);
  await settleSync(page);
}

/**
 * Press a sync control and wait out a limiter, if one answers.
 *
 * The suite runs from one address, so every test shares the server's per-source sign-in budget: a
 * run of legitimate creations inside a minute spends it. That is the limiter working, not the app
 * failing, so the suite waits the period the server named and presses once more. A third refusal is
 * something other than a limiter, and a test that swallowed it would be hiding a real fault.
 *
 * `attempts` is how many server-named windows this call may wait out after the action that was
 * already taken. Two is the default for an action this helper did not start; a caller that has
 * already spent one wait can ask for one more. A refusal that survives every attempt is left on
 * the page for the test's own assertion, never reported as a success.
 */
export async function settleSync(page, { label = 'Sync now', attempts = 2 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const reading = await settledStatus(page);
    if (!reading.includes(THROTTLED_LABEL)) return;
    if (!(await waitOutWindow(page, label))) return;
  }
}

/**
 * Wait for the status to read Synced and stay there, waiting out a limiter that arrives late.
 *
 * A sync can be started without a control to press afterwards: the second device's "Load from
 * server", or a scheduled sync that follows a save. A refusal from one of those changes the
 * status after the action that started it, so checking once can see the refusal and a test that
 * only asserted would fail on a legitimate wait. This waits the server's window and presses
 * Sync now, at most `attempts` times; a refusal after the last wait is thrown, not swallowed.
 *
 * `quietMs` is how long Synced must stay on screen. It is what lets the scheduled sync a moment
 * after a save show itself; the caller's own assertion still follows.
 */
export async function expectSynced(page, { attempts = 1, quietMs = 2_000, timeout = 30_000 } = {}) {
  let remaining = attempts;
  const deadline = Date.now() + timeout;

  for (;;) {
    const reading = await settledStatus(page, Math.max(1_000, deadline - Date.now()));

    if (reading.includes(THROTTLED_LABEL)) {
      if (remaining <= 0) {
        throw new Error(`the sign-in limiter refused after the last wait: ${reading}`);
      }
      remaining -= 1;
      if (!(await waitOutWindow(page, 'Sync now'))) {
        throw new Error(`the limiter refused and Sync now is no longer available: ${reading}`);
      }
      continue;
    }

    if (/Synced/i.test(reading)) {
      /* Give the save-made sync a moment to arrive; only a status that is still Synced after
         the quiet period is a settled one. */
      await page.waitForTimeout(quietMs);
      const after = await settledStatus(page);
      if (/Synced/i.test(after)) return;
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`sync did not settle on Synced: ${reading || 'no status'}`);
    }
    await page.waitForTimeout(250);
  }
}

/** Read the server's own wait, then press a sync control. Returns whether there was one to press. */
async function waitOutWindow(page, label) {
  const named = Number(await page.locator('#vault-status').getAttribute('data-retry-after'));
  const wait = Math.min(
    Number.isFinite(named) && named > 0 ? named * 1000 : 60_000,
    MAX_THROTTLE_WAIT_MS
  );

  /* A second of slack: the window is counted from the refused request, which was sent a moment
     before this line ran, and arriving one millisecond early spends an attempt for nothing. */
  await page.waitForTimeout(wait + 1_000);
  const modal = await openSettings(page);
  const item = await settingsItem(modal, new RegExp(`^${label}`));
  if (!(await item.count())) {
    /* The switch itself is gone (sync was turned off): nothing to press, so stop waiting. */
    if (await page.locator('#modal-root .settings-list').count()) await closeSettings(page);
    return false;
  }
  /* The control closes Settings itself before it starts the sync, so the next attempt opens it
     again rather than pressing into a stale sheet. Give the new attempt a moment to replace the
     old refusal on the status line; otherwise the next read sees the same "Not now" and counts a
     refusal that has not happened yet. */
  await item.click();
  await page.waitForTimeout(2_000);
  return true;
}

/** Ask the server for the other device's copy now, waiting out a limiter rather than failing on it. */
export async function syncNow(page) {
  const modal = await openSettings(page);
  await (await settingsItem(modal, /^Sync now/)).click();
  await settleSync(page);
}

/**
 * A real Chromium with (or without) the extension.
 *
 * `channel: 'chromium'` is what makes headless carry an extension: the headless shell has no extension machinery at
 * all, and a test that silently ran without the extension would pass for the wrong reason.
 */
export async function launch({ withExtension = true, slowMo = 0 } = {}) {
  const dir = profileDir();
  /* The shipped manifest has no loopback bridge, on purpose. The suite tests against a local vault, so it loads the
     development copy, which is the real folder plus the one reviewed `127.0.0.1` match. */
  const extensionDir = withExtension ? buildDevExtension({ outDir: profileDir(), localOrigin: BASE_URL }) : null;
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    headless: true,
    slowMo,
    viewport: { width: 1280, height: 1000 },
    args: withExtension
      ? [
          `--disable-extensions-except=${extensionDir}`,
          `--load-extension=${extensionDir}`,
          /* A first install opens the hosted vault before any route is registered, so the name is pointed at the
             machine itself: it fails at once instead of reaching for the deployed build on every test. */
          '--host-resolver-rules=MAP bookmarks.332321.xyz 127.0.0.1'
        ]
      : ['--host-resolver-rules=MAP bookmarks.332321.xyz 127.0.0.1']
  });

  /* A first install opens the hosted vault to ask its question. The suite answers that origin itself, so a test run
     never reaches the network and never depends on the deployed build. */
  await context.route('https://bookmarks.332321.xyz/**', (route) =>
    route.fulfill({ status: 204, contentType: 'text/html', body: '' })
  );

  await context.route(`${SITE}/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><title>${route.request().url()}</title><body><h1>mock page</h1></body>`
    })
  );

  return {
    context,
    async close() {
      await context.close();
      fs.rmSync(dir, { recursive: true, force: true });
      if (extensionDir) fs.rmSync(extensionDir, { recursive: true, force: true });
    }
  };
}

/** The id the browser gave the unpacked extension, read from its own worker rather than assumed. */
export async function extensionId(context) {
  let workers = context.serviceWorkers();
  if (workers.length === 0) {
    await context.waitForEvent('serviceworker', { timeout: 15_000 }).catch(() => {});
    workers = context.serviceWorkers();
  }
  const url = workers[0]?.url() ?? '';
  return url.startsWith('chrome-extension://') ? url.split('/')[2] : null;
}

/* ------------------------------------------------------------------ the vault */

export async function openVault(page) {
  await page.goto(`${BASE_URL}/`);
  await expect(page.locator('#lock-view')).toBeVisible();
  return page;
}

/**
 * The first-run usage question opens a beat after a vault does, over the whole page.
 *
 * The suite has no opinion on it, and a test that presses anything while it is up waits on a click
 * the backdrop never lets through — the test then fails on a timeout that names no defect. Answer it
 * once per profile; the decision is stored, so a later unlock does not ask again.
 */
export async function answerUsageQuestion(page) {
  /* The decision is stored on this device: once one unlock has answered it (or a test set it), no later unlock
     asks again and this returns at once rather than waiting out the dialog's delay. */
  const decided = await page
    .evaluate(() => localStorage.getItem('bookmarks-usage-consent') !== null)
    .catch(() => false);
  if (decided) return;

  const keep = page.locator('#modal-root').getByRole('button', { name: 'Keep private' });
  const shown = await keep
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  if (shown) await keep.click();
}

/** Make a vault and return the phrase it was sealed with, which the screen shows once. */

/**
 * Answer every first-run question a new vault or a fresh unlock asks: the usage opt-in and, when the companion
 * extension is present, its collection onboarding. A test that is about something else calls this so no question
 * sits over the page it is about to press.
 */
export async function dismissFirstRun(page) {
  await answerUsageQuestion(page);
  for (const [name, decline] of [
    ['Set up collection', /skip for now/i],
    ['Bring in this browser’s history?', /not now/i],
    ['Save future visits in this vault?', /not now/i]
  ]) {
    const dialog = page.getByRole('dialog', { name });
    /* A short wait: when the question is not asked the helper must not hold the page for seconds, because the
       caller may be reading a status sentence that fades. */
    const offered = await dialog
      .waitFor({ state: 'visible', timeout: 350 })
      .then(() => true)
      .catch(() => false);
    if (offered) await dialog.getByRole('button', { name: decline }).click();
  }
}

/** A new vault or a fresh unlock asks the first-run usage question a moment later; tests that do not test it answer it. */
async function dismissUsage(page) {
  await dismissFirstRun(page);
}

export async function createVault(page) {
  /* A device with nothing on it gets the welcome door; a device showing the unlock form gets the quiet button.
     Both open the same create sheet, so press whichever this device actually offers. */
  const welcome = page.locator('#welcome-create');
  const button = (await welcome.isVisible()) ? welcome : page.locator('#new-vault-button');
  await button.click();

  const phraseLine = page.locator('#modal-root .phrase-line');
  await expect(phraseLine).toBeVisible();
  const phrase = (await phraseLine.textContent()).trim();

  await page.locator('#modal-root').getByRole('button', { name: 'Next' }).click();
  await page.locator('#modal-root textarea').fill(phrase);
  await page.locator('#modal-root').getByRole('button', { name: 'Proceed' }).click();
  await page.locator('#modal-root').getByRole('checkbox', { name: /I have saved these twenty words/ }).check();
  await page.locator('#modal-root').getByRole('button', { name: /create vault/i }).click();

  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissUsage(page);
  return phrase;
}

/**
 * Reveal the phrase form on a device that holds nothing, then leave it on screen.
 *
 * A reloaded client settles after paint: its first lock-screen decision can arrive after a press
 * and put the welcome back. Press again until the form has stayed up for a moment.
 */
export async function revealPhraseForm(page) {
  const welcome = page.locator('#lock-welcome');
  const phrase = page.locator('#phrase');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await welcome.isVisible()) await page.getByRole('button', { name: 'I have a phrase' }).click();
    await page.waitForTimeout(350);
    if (await phrase.isVisible()) {
      await expect(welcome).toBeHidden();
      return;
    }
  }
  await expect(phrase).toBeVisible();
}

/**
 * Type the phrase on a device that holds nothing and press Unlock. The app may answer with the
 * server-copy question rather than the vault, so this stops after the press; the first-run usage
 * question is answered here so it cannot sit over the prompt that comes next.
 */
export async function enterPhrase(page, phrase) {
  await revealPhraseForm(page);
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  /* An unlock asks the usage question only; collection onboarding belongs to creating a vault or the setup link. */
  await answerUsageQuestion(page);
}

export async function unlockVault(page, phrase) {
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await answerUsageQuestion(page);
}

/**
 * Lock through Settings.
 *
 * The toolbar's Lock button is bound to the same close path; this helper presses the Settings item
 * so the sheet's own control keeps being exercised.
 */
export async function lockVault(page) {
  const modal = await openSettings(page);
  await (await settingsItem(modal, /lock the vault/i)).click();
  /* Locking forgets the remembered key, so it asks once before doing it. */
  const confirm = page.locator('#modal-root').getByRole('button', { name: /^Lock$/ });
  const asked = await confirm.waitFor({ state: 'visible', timeout: 2000 }).then(() => true).catch(() => false);
  if (asked) await confirm.click();
  await expect(page.locator('#lock-view')).toBeVisible({ timeout: 30_000 });
}

/**
 * Add one bookmark.
 *
 * An empty vault already has the form open, so the toggle is only pressed when the form is closed — pressing it on
 * an open form closes it, and the typing then lands nowhere.
 */
export async function addBookmark(page, { url, name = '' }) {
  if (!(await page.locator('#add-form').isVisible())) await page.locator('#add-toggle').click();
  await expect(page.locator('#add-form')).toBeVisible();
  await page.locator('#add-url').fill(url);
  if (name !== '') await page.locator('#add-name').fill(name);
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
}

/* ------------------------------------------------------------------ settings */

export async function openSettings(page) {
  const view = page.locator('#settings-view');
  if (!(await view.isVisible())) await page.locator('#settings-button').click();
  await expect(view).toBeVisible();
  const body = page.locator('#settings-body');
  await expect(body.locator('.settings-nav-item').first()).toBeVisible();
  /* The whole settings page, so a caller may read its heading as well as its rows. */
  return view;
}

/**
 * One row of the settings page, found wherever it lives.
 *
 * Settings is a page of panes. The helper walks the pane buttons until the row named is rendered, opens
 * the advanced disclosure when the row is inside one, and returns the row locator so the caller can
 * press or read it.
 */
export async function settingsItem(body, label) {
  const page = body.page();
  const nav = body.locator('.settings-nav-item');
  const count = await nav.count();
  for (let index = 0; index < count; index += 1) {
    await nav.nth(index).click();
    const pane = body.locator('.settings-pane');
    await expect(pane).toBeVisible();
    const details = pane.locator('details.settings-more');
    for (let at = 0; at < await details.count(); at += 1) {
      const open = await details.nth(at).getAttribute('open');
      if (open === null) await details.nth(at).locator('summary').click();
    }
    const matches = pane.locator('.settings-item').filter({ hasText: label });
    if ((await matches.count()) > 0) return matches.first();
  }
  return body.locator('.settings-item').filter({ hasText: label }).first();
}

/** Settings is a page now: Back leaves it, and the bookmarks return. */
export async function closeSettings(page) {
  const view = page.locator('#settings-view');
  for (let press = 0; press < 2 && (await view.isVisible()); press += 1) {
    const back = page.locator('#settings-back');
    if (await back.isVisible()) await back.click();
    else await page.keyboard.press('Escape');
    if (!(await view.isVisible())) break;
    if (press === 1) await page.keyboard.press('Escape');
  }
  await expect(view).toBeHidden();
}

/** Collection is off until the vault says otherwise, and the vault says it here. */
export async function enableCollection(page) {
  const modal = await openSettings(page);
  await (await settingsItem(modal, /collect links on this device/i)).click();
  await closeSettings(page);
}

export async function chooseSetting(page, label, value) {
  const modal = await openSettings(page);
  await (await settingsItem(modal, label)).locator('select').selectOption(value);
  await closeSettings(page);
}

/** Choose the fold every list on the page uses: domains, hosts or pages (the toolbar's Group control). */
export async function showCollectedAs(page, value) {
  const select = page.locator('#group-level');
  const map = { grouped: 'pages', addresses: 'pages', pages: 'pages', hosts: 'hosts', domains: 'domains' };
  await select.selectOption(map[value] ?? value);
}

export async function toggleSetting(page, label) {
  const modal = await openSettings(page);
  await (await settingsItem(modal, label)).locator('input[type=checkbox]').click();
  await closeSettings(page);
}

/* ------------------------------------------------------------------ the collected section */

export async function collectedRows(page) {
  const rows = page.locator('#collected-list .row:not(.row-head)');
  return rows.evaluateAll((nodes) =>
    nodes.map((node) => ({
      kind: node.dataset.kind ?? '',
      url: node.dataset.url,
      host: node.dataset.host,
      visits: Number(node.dataset.visits ?? 0),
      depth: Number(node.dataset.depth),
      name: node.querySelector('.row-name')?.textContent ?? '',
      address: node.querySelector('.row-host')?.textContent ?? ''
    }))
  );
}

export async function vaultRows(page) {
  return page
    .locator('#list .row:not(.row-head)')
    .evaluateAll((nodes) =>
      nodes.map((node) => ({
        kind: node.dataset.kind ?? '',
        depth: Number(node.dataset.depth ?? 0),
        name: node.querySelector('.row-name')?.textContent ?? '',
        address: node.querySelector('.row-host')?.textContent ?? '',
        uses: Number(node.querySelector('.clicks')?.textContent ?? '0')
      }))
    );
}

/** Open a mocked page in the same browser, which is what the extension counts. */
export async function visit(context, pathname) {
  const page = await context.newPage();
  await page.goto(`${SITE}${pathname}`);
  await page.waitForLoadState('load');
  return page;
}

/** Wait until the section agrees with the condition, because it fills from a message rather than a reload. */
export async function expectCollectedCount(page, count) {
  /* The leaf rows: pages in the pages fold, subdomain rows in the hosts fold, site rows in the domains fold.
     Parent rows (data-parent) roll their children up and the overflow pill is a control, not an address. */
  await expect(
    page.locator('#collected-list .row:not(.row-head):not([data-parent="true"]):not(.row-overflow)')
  ).toHaveCount(count, {
    timeout: 30_000
  });
}

export const test = base.extend({
  /* One browser per test file, because the profile carries the extension and its storage. */
  context: async ({}, use) => {
    const browser = await launch();
    await use(browser.context);
    await browser.close();
  },
  page: async ({ context }, use) => {
    const page = await context.newPage();
    /* A selector that never resolves should fail its own step, not run the test to its wall-clock limit. */
    page.setDefaultTimeout(20_000);
    await openVault(page);
    await use(page);
  }
});

export { expect };
