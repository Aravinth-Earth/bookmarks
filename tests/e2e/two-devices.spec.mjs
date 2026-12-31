/**
 * Two browsers, one phrase, one total.
 *
 * The claim this proves is the one a person cannot check by looking: each browser counts only what it saw, and the
 * number they read afterwards is the sum. Nothing here is stubbed — two separate Chromium profiles with the extension
 * loaded, one real server, and the sealed backup carried from the first to the second.
 *
 * The order matters and is the order a person would use: make the vault and turn sync on in the first browser, carry
 * the sealed backup to the second, count something in each, then reconcile.
 *
 * If a device's count were written into one shared number, the second browser would read 2 and the first 3; if a device
 * counted twice on every sync, the total would climb. Both show as a wrong number here.
 */

import {
  addBookmark,
  answerUsageQuestion,
  closeSettings,
  createVault,
  enableCollection,
  enterPhrase,
  expect,
  expectSynced,
  launch,
  lockVault,
  openSettings,
  openVault,
  revealPhraseForm,
  showCollectedAs,
  settingsItem,
  syncNow,
  test,
  toggleSetting,
  turnOnSyncPatiently,
  vaultRows,
  visit
} from './fixtures.mjs';

/** The uses count of the named row, read the way the person reads it. */
async function usesOf(page, name) {
  const rows = await vaultRows(page);
  const row = rows.find((each) => each.name === name);
  return row ? row.uses : null;
}

/** Wait until the named row reads the expected number, or say what it read instead. */
async function expectUses(page, name, expected) {
  await expect
    .poll(async () => usesOf(page, name), {
      timeout: 30_000,
      message: `${name} should read ${expected}`
    })
    .toBe(expected);
}

/**
 * The bookmark's own sheet: the total, then what this device and the others each contributed.
 *
 * The count column carries the split in its accessible name; the sheet is where a sighted reader
 * finds the same sentence. Both are read here so the two surfaces cannot drift apart.
 */
async function expectSplit(page, label, sentence) {
  if ((await page.locator('#list').getAttribute('data-view')) !== 'list') {
    await page.locator('#view-toggle').click();
    await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
  }

  await expect(page.locator('#list .row[data-id] .clicks').first()).toHaveAttribute('aria-label', label);

  await page.getByRole('button', { name: 'Edit Shared' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  await expect(sheet).toContainText(sentence);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
}

test('two browsers settle on the same visit counts, and nothing is counted twice', async ({ page, context }, testInfo) => {
  /* Two devices reconcile in both directions, and the server's per-source sign-in budget can make
     one of those presses wait out a window. The work is the same; the clock is not. */
  test.setTimeout(420_000);

  /* ---- the first browser: a vault, auto-add so visits drain into the log, a bookmark and two page loads ---- */
  const phrase = await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'pages');
  /* Automatic add drains the extension's buffer into this device's visit log, which is what sync sends. */
  await toggleSetting(page, /add collected links to the vault automatically/i);
  await addBookmark(page, { url: 'https://e2e.local/shared', name: 'Shared' });
  await visit(context, '/shared');
  await visit(context, '/shared');
  /* The hand add is one visit; the two page loads drained from the extension are two more. */
  await expectUses(page, '/shared', 3);

  await turnOnSyncPatiently(page, phrase);
  await expectSynced(page, { attempts: 1 });
  await closeSettings(page);
  await expectUses(page, '/shared', 3);

  /* ---- the sealed backup, carried to the second browser: the document, and the history this profile held then ---- */
  const modal = await openSettings(page);
  const download = page.waitForEvent('download');
  await (await settingsItem(modal, /sealed backup/i)).click();
  const backup = testInfo.outputPath('to-the-second-browser.json');
  await (await download).saveAs(backup);
  await closeSettings(page);

  /* ---- the second browser: a separate profile, the same phrase, the server's copy ---- */
  const second = await launch();
  try {
    const other = await openVault(await second.context.newPage());
    await enterPhrase(other, phrase);
    const prompt = other.getByRole('dialog', { name: 'This vault is on the server' });
    await expect(prompt, 'the copy exists on the server').toBeVisible({ timeout: 30_000 });
    await prompt.getByRole('button', { name: 'Load from server' }).click();
    await answerUsageQuestion(other);
    await expect(other.locator('#app-view')).toBeVisible({ timeout: 60_000 });
    await expect(other.locator('#vault-status')).toContainText(/Synced \d/i, { timeout: 30_000 });

    /* The bookmark arrives with the sealed vault; its visits arrive as sealed chunks on the sync. */
    await expect.poll(async () => (await vaultRows(other)).find((row) => row.name === '/shared')?.uses, { timeout: 60_000 }).toBe(3);

    /* Its extension reads the collector preferences that travelled with the vault (pushed on the merge): the two
       page loads are captured, drained into its own log and counted. */
    await visit(second.context, '/shared');
    await visit(second.context, '/shared');
    await expectUses(other, '/shared', 5);

    /* ---- the chunk is pushed by the second browser, pulled by the first, and the totals agree ---- */
    await syncNow(other);
    await expect(other.locator('#vault-status')).toContainText(/Synced \d/i, { timeout: 30_000 });
    await closeSettings(other);

    await syncNow(page);
    await expect(page.locator('#vault-status')).toContainText(/Synced \d/i, { timeout: 30_000 });
    await closeSettings(page);

    await expectUses(page, '/shared', 5);
    await expectUses(other, '/shared', 5);

    /* Reconciling again changes nothing: a chunk is sent once and each visit is folded in once. */
    await syncNow(page);
    await expect(page.locator('#vault-status')).toContainText(/Synced \d/i, { timeout: 30_000 });
    await closeSettings(page);
    await syncNow(other);
    await expect(other.locator('#vault-status')).toContainText(/Synced \d/i, { timeout: 30_000 });
    await closeSettings(other);
    await expectUses(page, '/shared', 5);
    await expectUses(other, '/shared', 5);

    /* ---- an older sealed backup cannot erase a visit taken after it ---- */
    /* `backup` was written before the second browser counted anything; restoring it merges the document and the
       rows it carries, which are already in this device's log, so the later visits stay exactly as they are. */
    await lockVault(page);
    await page.locator('#phrase').fill(phrase);
    const restoreChooser = page.waitForEvent('filechooser');
    await page.locator('#restore-button').click();
    await (await restoreChooser).setFiles(backup);
    await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
    await answerUsageQuestion(page);
    await expect(page.locator('#status')).toContainText(/backup restored and merged/i);

    await expectUses(page, '/shared', 5);
  } finally {
    await second.close();
  }
});
