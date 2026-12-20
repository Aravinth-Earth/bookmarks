/**
 * User journeys: the sentences a first-time visitor reads, and the small interactions around adding, finding,
 * sorting, locking, and the collected section — checked the way a person meets them (a message appears, a control is
 * disabled, focus lands somewhere useful) rather than by inspecting markup.
 *
 * Every test starts on a fresh browser profile with the extension loaded, so the vault and the extension's storage
 * are both empty and nothing depends on the order the tests run in.
 */

import {
  addBookmark,
  chooseSetting,
  closeSettings,
  collectedRows,
  createVault,
  enableCollection,
  expect,
  lockVault,
  openSettings,
  showCollectedAs,
  settingsItem,
  test,
  unlockVault,
  vaultRows,
  visit
} from './fixtures.mjs';

/* A new vault asks the first-run usage question a moment after it opens. These cases answer it so
   they never race it, without changing what the next page load does. */
async function keepUsagePrivate(page) {
  const dialog = page.getByRole('dialog', { name: 'Help improve Bookmarks?' });
  const seen = await dialog
    .waitFor({ state: 'visible', timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  if (seen) await dialog.getByRole('button', { name: 'Keep private' }).click();
}

/* The toolbar toggle names the view it moves to, so its own words say which view is on screen now. */
async function showListView(page) {
  if (/switch to list view/i.test((await page.locator('#view-toggle').getAttribute('aria-label')) ?? '')) {
    await page.locator('#view-toggle').click();
  }
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
}

async function showPillsView(page) {
  if (/switch to pills view/i.test((await page.locator('#view-toggle').getAttribute('aria-label')) ?? '')) {
    await page.locator('#view-toggle').click();
  }
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'pills');
}

const rows = (page) => page.locator('#list .row:not(.row-head)');

/**
 * Wait for the section to reach a size, and when it never does, say what the page heard back from the extension.
 * The section is optional and fills from a message, so "nothing appeared" is otherwise indistinguishable from
 * "no extension" — which is exactly what a person is left guessing at too.
 */
async function expectCollected(page, count) {
  const collected = page.locator('#collected-list .row:not(.row-head)');
  try {
    await expect(collected).toHaveCount(count, { timeout: 30_000 });
  } catch {
    const reply = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const id = 987654;
          const onMessage = (event) => {
            if (event.data?.source === 'bookmarks-collector' && event.data.id === id) {
              window.removeEventListener('message', onMessage);
              resolve(event.data.reply ?? null);
            }
          };
          window.addEventListener('message', onMessage);
          window.postMessage({ source: 'bookmarks-page', version: 1, id, type: 'hello' }, window.location.origin);
          setTimeout(() => resolve('no answer from any extension'), 2500);
        })
    );
    const origin = await page.evaluate(() => location.origin);
    throw new Error(
      `the collected section showed ${await collected.count()} row(s) instead of ${count}, and the page's own ` +
        `hello to the extension answered ${JSON.stringify(reply)} from origin ${origin}. ` +
        'The extension refuses the vault page on any origin that carries a port (see FINDINGS).'
    );
  }
}

/* ------------------------------------------------------------ 1. the first run */

test('a device that holds nothing explains itself, and a new vault lands on an empty list with the add form open', async ({
  page
}) => {
  /* What the lock screen says before anything has happened on this device. */
  await expect(page.locator('#lock-view')).toBeVisible();
  await expect(page.locator('.lede')).toContainText(/sealed in this browser/i);
  await expect(page.locator('.field-label').first()).toHaveText('Your phrase');
  await expect(page.locator('#phrase-hint')).toHaveText(
    'Words separated by spaces. The phrase is never sent anywhere.'
  );
  await expect(page.locator('#remember')).not.toBeChecked();
  await expect(page.locator('#remember-hint')).toContainText(/stores this vault's key and a sign-in secret/i);
  await expect(page.locator('#lock-device-note')).toHaveText(
    'No vault on this device yet. Enter your 13 words to load a synced one, or create a new vault.'
  );
  await expect(page.locator('#phrase')).toBeFocused();
  await expect(page.locator('#unlock-button')).toBeVisible();
  await expect(page.locator('#restore-button')).toBeVisible();

  /* Creating one: the phrase is shown, typed back, then acknowledged. */
  await page.locator('#new-vault-button').click();
  const modal = page.locator('#modal-root');
  await expect(modal.getByRole('dialog', { name: 'Your new vault' })).toBeVisible();

  const phrase = (await modal.locator('.phrase-line').textContent()).trim();
  expect(phrase.split(' ')).toHaveLength(20);

  await modal.getByRole('button', { name: 'Next' }).click();
  await expect(modal.getByRole('dialog', { name: 'Type the twenty words' })).toBeVisible();

  const wrong = `${phrase.split(' ').slice(0, 19).join(' ')} wrong`;
  await modal.locator('textarea').fill(wrong);
  await modal.getByRole('button', { name: 'Proceed' }).click();
  await expect(modal.locator('.modal-error')).toContainText(/not the phrase/i);

  await modal.locator('textarea').fill(phrase);
  await modal.getByRole('button', { name: 'Proceed' }).click();
  await expect(modal.getByRole('dialog', { name: /will not be shown again/i })).toBeVisible();

  const create = modal.getByRole('button', { name: /create vault/i });
  await expect(create).toBeDisabled();
  await modal.getByRole('checkbox').check();
  await expect(create).toBeEnabled();
  await create.click();

  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#status')).toContainText(
    'Vault created. Add a bookmark, or import a file from Settings.'
  );
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#empty')).toHaveText(
    'No bookmarks yet. Add one above, or import a file from Settings.'
  );
  await expect(page.locator('#vault-status')).toContainText(/0 bookmarks/);
  await expect(page.locator('#add-form')).toBeVisible();
  await expect(page.locator('#add-url')).toBeFocused();
});

/* -------------------------------------------------- 2. refusals in the add form */

test('a repeated address is named as already bookmarked, and a bad one is refused in the address field', async ({
  page
}) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/once', name: 'Once' });
  await expect(rows(page)).toHaveCount(1);

  /* The same address again, under a different name. */
  await addBookmark(page, { url: 'https://e2e.local/once', name: 'Again' });

  /* The message names what is already saved, and the field is emptied so the next Add is not the same refusal. */
  await expect(page.locator('#status')).toContainText(/“Once” is already saved/);
  await expect(rows(page)).toHaveCount(1);
  expect((await vaultRows(page)).map((row) => row.name)).toEqual(['Once']);
  await expect(page.locator('#add-form')).toBeVisible();
  await expect(page.locator('#add-url')).toHaveValue('');

  /* A scheme the app will not save: the message names it, and the field is marked and focused. */
  await page.locator('#add-url').fill('javascript:alert(1)');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect(page.locator('#status')).toContainText(/not a page address/);
  await expect(page.locator('#add-url')).toBeFocused();
  await expect(page.locator('#add-url')).toHaveAttribute('aria-invalid', 'true');
  await expect(rows(page)).toHaveCount(1);

  /* Text that is not an address at all. */
  await page.locator('#add-url').fill('not a url');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect(page.locator('#status')).toContainText(/“not a url” is not a page address/);
  await expect(page.locator('#add-url')).toBeFocused();
  await expect(rows(page)).toHaveCount(1);
});

test('pressing Add with nothing typed says what is missing', async ({ page }) => {
  await createVault(page);

  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();

  /* It used to say nothing at all, which reads as a broken button. */
  await expect(page.locator('#status')).toContainText(/type the address/i);
  await expect(page.locator('#add-url')).toBeFocused();
  await expect(page.locator('#add-url')).toHaveAttribute('aria-invalid', 'true');
  await expect(rows(page)).toHaveCount(0);
});

/* ----------------------------------------------------------------- 3. search */

test('a search with no match says so, and clearing it brings the list back', async ({ page }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/beta', name: 'Beta' });
  await expect(rows(page)).toHaveCount(2);

  await page.locator('#search').fill('zzz-nothing');

  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('#empty')).toHaveText('No bookmark matches “zzz-nothing”.');
  /* The line above the list still describes the vault, not the search. */
  await expect(page.locator('#vault-status')).toContainText(/2 bookmarks/);

  await page.locator('#search').fill('');

  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator('#empty')).toBeHidden();
  await expect(page.locator('#search')).toHaveValue('');
});

/* ------------------------------------------------------------------- 4. sort */

test('the sort control reorders the rows on screen', async ({ page }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/mike', name: 'Mike' });
  await addBookmark(page, { url: 'https://e2e.local/zeta', name: 'Zeta' });

  /* Nothing has been used yet, so the default "Most used" falls back to the name. */
  await expect(page.locator('#sort')).toHaveValue('clicks');
  expect((await vaultRows(page)).map((row) => row.name)).toEqual(['Alpha', 'Mike', 'Zeta']);

  await page.locator('#sort').selectOption('recent');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Zeta', 'Mike', 'Alpha']);

  await page.locator('#sort').selectOption('name');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike', 'Zeta']);
});

test('manual sort keeps the added order on this device and reorders by keyboard and drag', async ({ page, context }) => {
  const phrase = await createVault(page);
  await keepUsagePrivate(page);
  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/mike', name: 'Mike' });
  await addBookmark(page, { url: 'https://e2e.local/zeta', name: 'Zeta' });

  await page.locator('#sort').selectOption('manual');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike', 'Zeta']);
  await expect(page.locator('#view-hint')).toBeVisible();

  /* Alt+↓ on the first row moves it below the next one, says where it went, and stays after a reload. */
  await rows(page).first().locator('.row-link').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha', 'Zeta']);
  await expect(page.locator('#status')).toContainText('Alpha moved to position 2 of 3');
  await expect(page.locator('#vault-status')).toContainText(/saved \d/i);

  await page.reload();
  await unlockVault(page, phrase);
  await expect(page.locator('#sort')).toHaveValue('manual');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha', 'Zeta']);

  /* A bookmark added later takes the bottom. */
  await addBookmark(page, { url: 'https://e2e.local/beta', name: 'Beta' });
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha', 'Zeta', 'Beta']);

  /* Pills drag too: the last pill dropped on the first takes its place. */
  await showPillsView(page);
  const from = await rows(page).last().boundingBox();
  const to = await rows(page).first().boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Beta', 'Mike', 'Alpha', 'Zeta']);

  /* The table rows drag too: the last row's hover grip dropped above the first takes its place. */
  await showListView(page);
  await rows(page).last().hover();
  const listGrip = await rows(page).last().locator('.row-grip').boundingBox();
  const listTo = await rows(page).first().boundingBox();
  await page.mouse.move(listGrip.x + listGrip.width / 2, listGrip.y + listGrip.height / 2);
  await page.mouse.down();
  await page.mouse.move(listTo.x + listTo.width / 3, listTo.y + 2, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Zeta', 'Beta', 'Mike', 'Alpha']);

  /* Opening a row still counts the use, and in Manual the count never re-sorts the list. */
  const [opened] = await Promise.all([
    context.waitForEvent('page'),
    rows(page).first().locator('.row-link').click()
  ]);
  await opened.close();
  await page.waitForTimeout(1200);
  const afterClick = await vaultRows(page);
  expect(afterClick[0].uses).toBe(1);
  expect(afterClick.map((row) => row.name)).toEqual(['Zeta', 'Beta', 'Mike', 'Alpha']);
});

test('manual ignores a pin and keeps filtered rows in their hidden slots', async ({ page }) => {
  await createVault(page);
  await keepUsagePrivate(page);
  await addBookmark(page, { url: 'https://e2e.local/beta', name: 'Beta' });
  await addBookmark(page, { url: 'https://e2e.local/mike', name: 'Mike' });
  await addBookmark(page, { url: 'https://e2e.local/zeta', name: 'Zeta' });
  await showListView(page);

  /* Pinning still leads the derived order, and Manual ignores it. */
  await page.getByRole('button', { name: 'Pin Zeta' }).click();
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Zeta', 'Beta', 'Mike']);
  await page.locator('#sort').selectOption('manual');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Beta', 'Mike', 'Zeta']);

  /* A search on "ta" shows Beta and Zeta; moving Zeta above Beta leaves Mike's hidden slot alone. */
  await page.locator('#search').fill('ta');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Beta', 'Zeta']);
  await rows(page).last().locator('.row-link').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Zeta', 'Beta']);

  await page.locator('#search').fill('');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Zeta', 'Mike', 'Beta']);
});

/* --------------------------------------------------------- 5. lock and unlock */

test('locking says this device holds a vault, and the phrase opens it again', async ({ page }) => {
  const phrase = await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/kept', name: 'Kept' });
  await expect(rows(page)).toHaveCount(1);

  await lockVault(page);

  await expect(page.locator('#app-view')).toBeHidden();
  await expect(page.locator('#lock-device-note')).toBeVisible();
  await expect(page.locator('#lock-device-note')).toHaveText(
    'This device holds a vault. Enter its phrase to open it.'
  );
  await expect(page.locator('#lock-error')).toBeVisible();
  await expect(page.locator('#lock-error')).toHaveText('Locked. Enter your phrase to reopen the vault.');
  await expect(page.locator('#phrase')).toBeFocused();
  await expect(page.locator('#phrase')).toHaveValue('');

  await unlockVault(page, phrase);

  expect((await vaultRows(page)).map((row) => row.name)).toEqual(['Kept']);
  await expect(page.locator('#lock-device-note')).toBeHidden();
  await expect(page.locator('#lock-error')).toBeHidden();
});

/* -------------------------------------------------------------- 6. settings */

/* Known defect: one Escape closes the dialog and the add form behind it, and focus lands on Add. */
test('settings opens with the keyboard inside it, closes with Escape, and names the collection switch', async ({
  page
}) => {
  await createVault(page);

  const modal = await openSettings(page);
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  /* The keyboard starts on a control in the sheet, not on the chip row above it. */
  await expect(page.locator('#modal-root select:focus')).toHaveCount(1);

  /* The switch says what it does while it is off, and says its state once it is on. */
  await expect(await settingsItem(modal, /collect links on this device/i)).toContainText(/off by default/i);
  await expect(modal.getByRole('heading', { name: 'Collected links' })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(modal.locator('.settings-list')).toHaveCount(0);
  /* One Escape closes Settings. The add form behind it was open before and is not part of that press. */
  await expect(page.locator('#add-form')).toBeVisible();
  await expect(page.locator('#settings-button')).toBeFocused();

  await page.locator('#settings-button').click();
  /* The row is behind the Collected door; the helper opens it. After the press it is found by what it is, not by the
     words it is about to change. */
  await (await settingsItem(modal, /collect links on this device/i)).click();
  const collectionRow = modal.locator('[data-setting="collector-enabled"]');

  /* The sheet stays where it is and the row says the change landed, which is the whole point of the redesign. */
  await expect(collectionRow.locator('strong')).toHaveText('Collection: on');
  await expect(collectionRow).toContainText(/saved/i);
  await expect(collectionRow).toBeVisible();

  await closeSettings(page);
});

/* ------------------------------------- 7. a setting change reaches the section */

test('a collection setting regroups the section without a reload', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);

  /* Two pages on one host. The default view groups them under the site, the host and each page. */
  await visit(context, '/one');
  await visit(context, '/two');
  await expect(page.locator('#collected-count')).toContainText(/2 addresses . 2 visits/, { timeout: 30_000 });
  await expectCollected(page, 4);

  await page.evaluate(() => {
    window.__uxNoReload = true;
  });
  await chooseSetting(page, /show collected links as/i, 'hosts');

  await expectCollected(page, 1);
  const [row] = await collectedRows(page);
  expect(row.host).toBe('e2e.local');
  expect(row.visits).toBe(2);
  expect(await page.evaluate(() => window.__uxNoReload === true)).toBe(true);
});

/* -------------------------------------------------------- 8. approving a row */

test('a collected row is approved with a message, and the bar counts what is selected', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'addresses');
  await visit(context, '/approve-me');
  await visit(context, '/keep-me');
  await expectCollected(page, 2);
  await showListView(page);

  /* The row's own Add approves just that one, and says which. */
  const approve = page.locator('#collected-list .row[data-url="https://e2e.local/approve-me"] [data-action=collect]');
  await approve.click();
  await expect(page.locator('#status')).toContainText(/added approve-me/i);
  await expect(rows(page)).toHaveCount(1);
  expect((await vaultRows(page))[0].name).toBe('approve-me');

  /* What is left: one row, nothing selected, and nothing to press yet. */
  await expectCollected(page, 1);
  await expect(page.locator('#collected-bar')).toBeVisible();
  await expect(page.locator('#collected-bar-count')).toHaveText('1 collected');
  for (const id of ['#collected-add', '#collected-dismiss', '#collected-exclude']) {
    await expect(page.locator(id)).toBeDisabled();
  }

  await page.locator('#collected-list [data-pick]').first().check();
  await expect(page.locator('#collected-bar-count')).toHaveText('1 of 1 selected');
  await expect(page.locator('#collected-add')).toBeEnabled();

  await page.locator('#collected-add').click();

  await expect(page.locator('#status')).toContainText(/added 1 link\./i);
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator('#collected')).toBeHidden({ timeout: 20_000 });
});

/* --------------------------------------------- 9. selection across the views */

test('switching views keeps the collected selection and the bar consistent', async ({ page, context }) => {
  await createVault(page);
  await enableCollection(page);
  await showCollectedAs(page, 'addresses');
  await visit(context, '/first-choice');
  await visit(context, '/second-choice');
  await expectCollected(page, 2);
  await showListView(page);

  await expect(page.locator('#collected-bar-count')).toHaveText('2 collected');
  await page.locator('#collected-list [data-pick]').nth(1).check();
  await expect(page.locator('#collected-bar-count')).toHaveText('1 of 2 selected');
  await expect(page.locator('#collected-add')).toBeEnabled();
  await expect(page.locator('#collected-exclude')).toBeEnabled();

  /* Pills are for reading; the bar is list furniture. */
  await showPillsView(page);
  await expect(page.locator('#collected')).toBeVisible();
  await expect(page.locator('#collected-bar')).toBeHidden();

  await showListView(page);
  await expect(page.locator('#collected-bar')).toBeVisible();
  await expect(page.locator('#collected-bar-count')).toHaveText('1 of 2 selected');

  const checked = await page
    .locator('#collected-list [data-pick]')
    .evaluateAll((nodes) => nodes.filter((node) => node.checked).map((node) => node.dataset.pick));
  expect(checked).toEqual(['https://e2e.local/second-choice']);

  await page.locator('#collected-all').check();
  await expect(page.locator('#collected-bar-count')).toHaveText('2 of 2 selected');
  await expect(page.locator('#collected-add')).toBeEnabled();
});

/* ------------------------------------------------------- 10. delete and undo */

test('a count change leaves a line in the bookmark sheet and in Settings, and none in localStorage', async ({
  page,
  context
}) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/activity', name: 'Activity' });
  await showListView(page);

  /* Two opens from the list: each is a count change, so each is a line. */
  for (let index = 0; index < 2; index += 1) {
    const [opened] = await Promise.all([
      context.waitForEvent('page'),
      page.locator('#list .row[data-id] .row-link').first().click()
    ]);
    await opened.close();
    await page.waitForTimeout(50);
  }
  await expect.poll(async () => (await vaultRows(page))[0].uses).toBe(2);

  await page.getByRole('button', { name: 'Edit Activity' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  const bookmarked = sheet.getByRole('list', { name: 'Activity for Activity' });
  await expect(bookmarked).toBeVisible();
  const lines = bookmarked.getByRole('listitem');
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText('Opened from this list');
  await expect(lines.first()).toContainText('this device');
  await expect(lines.first()).toContainText('1 → 2 uses');
  await sheet.getByRole('button', { name: 'Cancel' }).click();

  /* Settings carries the same lines across bookmarks, newest first, and opening it writes none. */
  const modal = await openSettings(page);
  const recent = modal.getByRole('list', { name: 'Recent count activity' });
  await expect(recent).toBeVisible();
  await expect(recent.getByRole('listitem')).toHaveCount(2);
  await expect(recent.getByRole('listitem').first()).toContainText('Activity');
  await expect(recent.getByRole('listitem').first()).toContainText('Opened from this list');
  await closeSettings(page);

  /* The address is in the sealed vault, not in the page's own local storage. */
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  expect(storage).not.toContain('e2e.local/activity');
});

test('a right-click on a bookmark counts once, as a left click does', async ({ page, context }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/right-click', name: 'Right click' });
  await showListView(page);

  const link = page.locator('#list .row[data-id] .row-link').first();

  /* A right-click never fires `click`; it must still raise the count by exactly one, even where the
     browser also emits `auxclick` for the same gesture. */
  await link.click({ button: 'right' });
  await expect.poll(async () => (await vaultRows(page))[0].uses).toBe(1);

  /* The primary path is unchanged: one more open, one more use. */
  const [opened] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await opened.close();
  await expect.poll(async () => (await vaultRows(page))[0].uses).toBe(2);
});

test('a deleted bookmark is offered back with Undo', async ({ page }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/keep-me', name: 'Keep me' });
  await showListView(page);

  await page.getByRole('button', { name: 'Delete Keep me' }).click();

  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('#status')).toContainText(/deleted keep me/i);
  const undo = page.locator('#status').getByRole('button', { name: /undo/i });
  await expect(undo).toBeVisible();

  await undo.click();

  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator('#status')).toContainText(/restored keep me/i);
  expect((await vaultRows(page)).map((row) => row.name)).toEqual(['Keep me']);
});

/* -------------------------------------------- 11. import and export entry points */

test('import and export are reachable from Settings', async ({ page }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://e2e.local/exported', name: 'Exported' });

  const modal = await openSettings(page);
  await expect(modal.getByRole('heading', { name: 'Export' })).toBeVisible();
  await expect(modal.getByRole('heading', { name: 'Import' })).toBeVisible();

  for (const name of [/^sealed backup/i, /^plain json/i, /^browser bookmarks/i, /^a json or html file/i]) {
    await expect(modal.getByRole('button', { name })).toBeEnabled();
  }

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    modal.getByRole('button', { name: /^plain json/i }).click()
  ]);
  expect(download.suggestedFilename()).toMatch(/^bookmarks-\d{4}-\d{2}-\d{2}\.json$/);
  await expect(page.locator('#status')).toContainText(/plain export downloaded. it is not encrypted\./i);
  await expect(modal.locator('.settings-list')).toHaveCount(0);

  /* The import entry point opens a file picker; naming a file is not needed to prove it is there. */
  await page.locator('#settings-button').click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    modal.getByRole('button', { name: /^a json or html file/i }).click()
  ]);
  expect(chooser).toBeTruthy();
  await chooser.setFiles([]).catch(() => {});
});

/* -------------------------------------------- 12. single-category bookmarks */

test('a bookmark carries one category, and the category control filters and groups the list', async ({
  page
}) => {
  await createVault(page);
  await keepUsagePrivate(page);
  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/mike', name: 'Mike' });
  await addBookmark(page, { url: 'https://e2e.local/zeta', name: 'Zeta' });
  await showListView(page);
  await expect(rows(page)).toHaveCount(3);

  async function setCategory(name, value) {
    await page.getByRole('button', { name: `Edit ${name}` }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
    await sheet.getByLabel('Category').fill(value);
    await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(sheet).toBeHidden();
  }

  await setCategory('Alpha', 'Reading');
  await setCategory('Mike', 'Reading');
  await setCategory('Zeta', 'Work');

  /* The badge follows the bookmark in the flat list. */
  await expect(
    page.locator('#list .row[data-id]').filter({ hasText: 'Alpha' }).locator('.row-category')
  ).toHaveText('Reading');
  await expect(
    page.locator('#list .row[data-id]').filter({ hasText: 'Zeta' }).locator('.row-category')
  ).toHaveText('Work');

  const categoryOptions = () =>
    page
      .locator('#category option')
      .evaluateAll((nodes) => nodes.map((node) => `${node.value}|${node.textContent}`));

  await expect(page.locator('#category')).toHaveValue('all');
  expect(await categoryOptions()).toEqual([
    'all|All',
    'group|Group by category',
    'category:reading|Reading',
    'category:work|Work'
  ]);

  /* A single category filters the flat list and keeps the sort order. */
  await page.locator('#category').selectOption('category:reading');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike']);
  await expect(rows(page)).toHaveCount(2);

  /* Group by category renders sections in the list view. */
  await page.locator('#category').selectOption('group');
  await expect(page.locator('#list')).toHaveAttribute('data-grouped', 'true');
  await expect(page.locator('#list')).not.toHaveAttribute('role', 'table');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike', 'Zeta']);
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Reading',
    'Work'
  ]);
  expect(await page.locator('#list > .category-heading .category-count').allTextContents()).toEqual([
    '2',
    '1'
  ]);
  await expect(page.locator('#list .row[data-id] .row-category').first()).toBeHidden();

  /* Search still narrows each section, and sort still orders rows inside them. */
  await page.locator('#search').fill('zeta');
  await expect(rows(page)).toHaveCount(1);
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Work'
  ]);
  await page.locator('#search').fill('');
  await expect(rows(page)).toHaveCount(3);

  await page.locator('#sort').selectOption('recent');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha', 'Zeta']);
  await page.locator('#sort').selectOption('clicks');

  /* The same sections render in the pills view. */
  await showPillsView(page);
  await expect(page.locator('#list > .category-heading')).toHaveCount(2);
  await expect(page.locator('#list > .category-heading .category-title').first()).toBeVisible();
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Reading',
    'Work'
  ]);
  await expect(rows(page)).toHaveCount(3);
  await showListView(page);

  /* Clearing a category moves the bookmark to Uncategorized and adds the option at the end. */
  await setCategory('Zeta', '');
  await expect(
    page.locator('#list .row[data-id]').filter({ hasText: 'Zeta' }).locator('.row-category')
  ).toHaveCount(0);
  expect(await categoryOptions()).toEqual([
    'all|All',
    'group|Group by category',
    'category:reading|Reading',
    'category:|Uncategorized'
  ]);

  await page.locator('#category').selectOption('category:');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Zeta']);

  await page.locator('#category').selectOption('group');
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Reading',
    'Uncategorized'
  ]);
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike', 'Zeta']);

  /* Adding a bookmark offers the same category field, with the vault's categories as suggestions. */
  if (!(await page.locator('#add-form').isVisible())) await page.locator('#add-toggle').click();
  await expect(page.locator('#add-form')).toBeVisible();
  await page.locator('#add-url').fill('https://e2e.local/beta');
  await page.locator('#add-name').fill('Beta');
  await page.locator('#add-category').fill('Work');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect(rows(page)).toHaveCount(4);
  await expect(page.locator('#add-category')).toHaveValue('');
  expect(await categoryOptions()).toEqual([
    'all|All',
    'group|Group by category',
    'category:reading|Reading',
    'category:work|Work',
    'category:|Uncategorized'
  ]);
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Reading',
    'Work',
    'Uncategorized'
  ]);
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike', 'Beta', 'Zeta']);
  await page.locator('#category').selectOption('all');
  await expect(
    page.locator('#list .row[data-id]').filter({ hasText: 'Beta' }).locator('.row-category')
  ).toHaveText('Work');
});

test('the category combobox finds or creates a category, and a section Add prefills it', async ({ page }) => {
  await createVault(page);
  await keepUsagePrivate(page);
  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/beta', name: 'Beta' });
  await showListView(page);

  /* Typing a new label offers a clear Create choice; editing an existing one is a click away. */
  await page.getByRole('button', { name: 'Edit Alpha' }).click();
  let sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  const editCategory = sheet.getByLabel('Category', { exact: true });
  await editCategory.fill('Reading');
  const createReading = page.locator('.category-option', { hasText: 'Create “Reading”' });
  await expect(createReading).toBeVisible();
  await createReading.click();
  await expect(editCategory).toHaveValue('Reading');
  await sheet.getByRole('button', { name: 'Save' }).click();

  await page.getByRole('button', { name: 'Edit Beta' }).click();
  sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  const editBetaCategory = sheet.getByLabel('Category', { exact: true });
  await editBetaCategory.focus();
  const readingOption = page.locator('.category-option', { hasText: /^Reading$/ });
  await expect(readingOption).toBeVisible();
  await editBetaCategory.fill('Rea');
  await expect(readingOption).toBeVisible();
  await readingOption.click();
  await expect(editBetaCategory).toHaveValue('Reading');
  await sheet.getByRole('button', { name: 'Save' }).click();

  /* Group adds straight into its own section with that category preselected. */
  await page.locator('#category').selectOption('group');
  await page.getByRole('button', { name: 'Add bookmark to Reading' }).click();
  await expect(page.locator('#add-form')).toBeVisible();
  await expect(page.locator('#add-category')).toHaveValue('Reading');
  await page.locator('#add-url').fill('https://e2e.local/gamma');
  await page.locator('#add-name').fill('Gamma');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Beta', 'Gamma']);

  /* The global Add starts clean after a save; typing a new category offers Create. */
  await page.locator('#add-toggle').click();
  await expect(page.locator('#add-category')).toHaveValue('');
  await page.locator('#add-category').fill('Work');
  const createWork = page.locator('.category-option', { hasText: 'Create “Work”' });
  await expect(createWork).toBeVisible();
  await createWork.click();
  await page.locator('#add-url').fill('https://e2e.local/delta');
  await page.locator('#add-name').fill('Delta');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect
    .poll(async () => (await page.locator('#list > .category-heading .category-title').allTextContents()))
    .toEqual(['Reading', 'Work']);
  await expect(page.locator('#add-url')).toHaveValue('');
  await expect(page.locator('#add-name')).toHaveValue('');

  /* Cancelling also clears every typed field, so the next Add starts clean. */
  await page.locator('#add-toggle').click();
  const addControls = await page
    .locator('#add-form input, #add-form select, #add-form .add-actions .button')
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          id: node.id || node.textContent.trim(),
          height: box.height,
          y: box.y,
          background: style.backgroundColor,
          border: style.borderTopColor
        };
      })
    );
  const heights = addControls.map((control) => control.height);
  const tops = addControls.map((control) => control.y);
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(0.6);
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(0.6);
  const startControl = addControls.find((control) => control.id === 'add-start');
  const urlControl = addControls.find((control) => control.id === 'add-url');
  expect(startControl.background).toBe(urlControl.background);
  expect(startControl.border).toBe(urlControl.border);
  await page.locator('#add-url').fill('https://e2e.local/stale');
  await page.locator('#add-name').fill('Stale name');
  await page.locator('#add-start').fill('9');
  await page.locator('#add-category').fill('Stale category');
  await page.locator('#add-cancel').click();
  await page.locator('#add-toggle').click();
  await expect(page.locator('#add-url')).toHaveValue('');
  await expect(page.locator('#add-name')).toHaveValue('');
  await expect(page.locator('#add-start')).toHaveValue('');
  await expect(page.locator('#add-category')).toHaveValue('');

  /* Initial uses is an optional starting count, kept as a real field in the compact Add row. */
  await page.locator('#add-url').fill('https://e2e.local/counted');
  await page.locator('#add-name').fill('Counted');
  await page.locator('#add-start').fill('9');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect
    .poll(async () => (await vaultRows(page)).find((row) => row.name === 'Counted')?.uses)
    .toBe(9);
});

test('manual sort moves rows in a single category and inside a grouped category', async ({ page }) => {
  await createVault(page);
  await keepUsagePrivate(page);
  await addBookmark(page, { url: 'https://e2e.local/alpha', name: 'Alpha' });
  await addBookmark(page, { url: 'https://e2e.local/mike', name: 'Mike' });
  await addBookmark(page, { url: 'https://e2e.local/zeta', name: 'Zeta' });
  await showListView(page);

  async function setCategory(name, value) {
    await page.getByRole('button', { name: `Edit ${name}` }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
    await sheet.getByLabel('Category').fill(value);
    await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(sheet).toBeHidden();
  }

  await setCategory('Alpha', 'Reading');
  await setCategory('Mike', 'Reading');
  await setCategory('Zeta', 'Work');
  await page.locator('#sort').selectOption('manual');

  /* A single-category flat view reorders only the rows it shows. */
  await page.locator('#category').selectOption('category:reading');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike']);
  await rows(page).first().locator('.row-link').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha']);

  /* In the grouped view the keyboard moves a row inside its own section. */
  await page.locator('#category').selectOption('group');
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Reading',
    'Work'
  ]);
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha', 'Zeta']);
  await rows(page).nth(1).locator('.row-link').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Alpha', 'Mike', 'Zeta']);
  await expect(page.locator('#status')).toContainText('Alpha moved to position 1 of 2 in Reading');

  /* Dragging inside the section does the same and leaves the other section alone. */
  await rows(page).first().hover();
  const from = await rows(page).first().locator('.row-grip').boundingBox();
  const to = await rows(page).nth(1).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 3, to.y + to.height / 2 + 6, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(async () => (await vaultRows(page)).map((row) => row.name))
    .toEqual(['Mike', 'Alpha', 'Zeta']);
  expect(await page.locator('#list > .category-heading .category-title').allTextContents()).toEqual([
    'Reading',
    'Work'
  ]);
});
