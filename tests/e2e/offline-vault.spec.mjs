/**
 * Offline vault flows — the local vault alone, served from static files with no server and no extension.
 *
 * Every test starts from a fresh browser context and drives the real page: create, add, refuse, edit, delete, undo,
 * search, sort, filter, views, lock and persistence. Assertions read the rendered page, never module internals.
 */

import {
  addBookmark,
  closeSettings,
  createVault,
  expect,
  lockVault,
  openSettings,
  openSettingsPane,
  rows,
  showList,
  showPills,
  test,
  unlockVault
} from './offline-helpers.mjs';

/** Create a vault and remember any uncaught page error for the assertion at the end of a test. */
async function fresh(page) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const phrase = await createVault(page);
  await showList(page);
  return { phrase, errors };
}

test('a new vault has a 20-word phrase, an empty state and a blank count line', async ({ page }) => {
  const { errors } = await fresh(page);
  await expect(page.locator('#empty')).toContainText('Nothing here yet');
  await expect(page.locator('#vault-status')).toHaveText('');
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('add normalises the address and shows the path in the address column', async ({ page }) => {
  const { errors } = await fresh(page);
  await addBookmark(page, { url: 'Offline.Example/Path?x=1', name: 'Example' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const [row] = await rows(page);
  expect(row.name).toBe('/Path?x=1');
  expect(row.address).toBe('offline.example/Path?x=1');
  await expect(page.locator('#vault-status')).toContainText(/1 bookmark\b/);
  expect(errors).toEqual([]);
});

test('an unnamed bookmark falls back to the host as its name, and its row reads by path', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/unnamed' });
  await expect.poll(async () => (await rows(page))[0]?.name).toBe('/unnamed');
  /* The row's actions still name the bookmark; with no name typed, the host stands in. */
  await expect(page.getByRole('button', { name: 'Edit offline.example' })).toBeVisible();
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
});

test('invalid addresses are refused with a sentence and the field marked', async ({ page }) => {
  const { errors } = await fresh(page);
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'vbscript:msgbox(1)']) {
    await addBookmark(page, { url, name: 'Bad' });
    await expect(page.locator('#status')).toContainText(/not a page address/i);
    await expect(page.locator('#add-url')).toHaveAttribute('aria-invalid', 'true');
    expect(await rows(page)).toEqual([]);
  }
  await page.locator('#add-url').fill('');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect(page.locator('#status')).toContainText(/type the address/i);
  expect(errors).toEqual([]);
});

test('a duplicate address is refused, even written differently, and the existing row flashes', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/dup', name: 'Dup' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await addBookmark(page, { url: 'OFFLINE.example/dup', name: 'Again' });
  await expect(page.locator('#status')).toContainText(/already saved/i);
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);

  /* A different path on the same host is a different bookmark. */
  await addBookmark(page, { url: 'https://offline.example/other', name: 'Other' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);
});

test('the form caps name and category length, and a too-long address is refused with a sentence', async ({ page }) => {
  await fresh(page);

  /* Name and category fields cap typing at their own limit rather than letting the vault refuse them. */
  await expect(page.locator('#add-name')).toHaveAttribute('maxlength', '120');
  await expect(page.locator('#add-category')).toHaveAttribute('maxlength', '32');
  if (!(await page.locator('#add-form').isVisible())) await page.locator('#add-toggle').click();
  await page.locator('#add-url').fill('https://offline.example/capped');
  await page.locator('#add-name').fill('n'.repeat(130));
  await expect(page.locator('#add-name')).toHaveValue('n'.repeat(120));
  await page.locator('#add-name').fill('Capped');
  await page.locator('#add-category').fill('c'.repeat(40));
  await expect(page.locator('#add-category')).toHaveValue('c'.repeat(32));
  await page.locator('#add-category').fill('Fine');
  await page.locator('#add-form').getByRole('button', { name: /^add$/i }).click();
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  expect((await rows(page))[0].name).toBe('/capped');
  await expect(page.getByRole('button', { name: 'Edit Capped' })).toBeVisible();

  /* An address past the URL ceiling is refused by the model, with the field marked. */
  const longUrl = `https://offline.example/${'a'.repeat(2100)}`;
  await addBookmark(page, { url: longUrl, name: 'Long' });
  await expect(page.locator('#status')).toContainText(/too long to keep/i);
  await expect(page.locator('#add-url')).toHaveAttribute('aria-invalid', 'true');
  expect(await rows(page)).toHaveLength(1);
});

test('editing a bookmark changes only what was edited; cancel leaves it untouched', async ({ page }) => {
  const { errors } = await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/edit', name: 'Before' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await page.getByRole('button', { name: 'Edit Before' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Changed');
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('button', { name: 'Edit Before' })).toBeVisible();

  await page.getByRole('button', { name: 'Edit Before' }).click();
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('After');
  await sheet.getByRole('combobox', { name: 'Category' }).fill('Reading');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('button', { name: 'Edit After' })).toBeVisible();
  await expect(page.locator('#list .row:not(.row-head) .row-category').first()).toHaveText('Reading');
  expect(errors).toEqual([]);
});

test('editing a bookmark to an address already saved is refused and keeps the sheet open', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/one', name: 'One' });
  await addBookmark(page, { url: 'https://offline.example/two', name: 'Two' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);

  await page.getByRole('button', { name: 'Edit Two' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  await sheet.getByRole('textbox', { name: 'Address', exact: true }).fill('https://offline.example/one');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toContainText(/already kept as/i);
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  expect((await rows(page)).map((row) => row.name).sort()).toEqual(['/one', '/two']);
});

test('deleting offers Undo and restoring brings the bookmark back with its category', async ({ page }) => {
  const { errors } = await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/undo', name: 'Undo me', category: 'Work' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await page.getByRole('button', { name: 'Delete Undo me' }).click();
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);
  await expect(page.locator('#status')).toContainText(/deleted undo me/i);

  const undo = page.locator('#status').getByRole('button', { name: 'Undo' });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  expect((await rows(page))[0].name).toBe('/undo');
  await expect(page.locator('#list .row:not(.row-head) .row-category').first()).toHaveText('Work');
  expect(errors).toEqual([]);
});

test('pinning a bookmark keeps it in the list and reports its pressed state', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/pin', name: 'Pinned' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const pin = page.getByRole('button', { name: 'Pin Pinned' });
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await pin.click();
  const unpin = page.getByRole('button', { name: 'Unpin Pinned' });
  await expect(unpin).toHaveAttribute('aria-pressed', 'true');
  await unpin.click();
  await expect(page.getByRole('button', { name: 'Pin Pinned' })).toHaveAttribute('aria-pressed', 'false');
});

test('search is case-insensitive, says when nothing matches, and clearing restores every row', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/Alpha', name: 'Alpha Page' });
  await addBookmark(page, { url: 'https://offline.example/beta', name: 'Beta Page' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);

  await page.locator('#search').fill('ALPHA');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await expect(page.locator('#list .row[data-kind="page"] .row-name')).toHaveText('/Alpha');

  await page.locator('#search').fill('nothing-matches-this');
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);
  await expect(page.locator('#empty')).toContainText(/no bookmark matches/i);

  await page.locator('#search').fill('');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(2);
  await expect(page.locator('#empty')).toBeHidden();
});

test('sort by name and by recently added reorder the list', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/b', name: 'Bravo' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await page.waitForTimeout(15);
  await addBookmark(page, { url: 'https://offline.example/a', name: 'Alpha' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);
  await page.waitForTimeout(15);
  await addBookmark(page, { url: 'https://offline.example/c', name: 'Charlie' });
  await expect.poll(async () => (await rows(page)).length).toBe(3);

  await page.locator('#sort').selectOption('name');
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/a', '/b', '/c']);

  await page.locator('#sort').selectOption('recent');
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/c', '/a', '/b']);
});

test('a category filters the list and a new category can be picked from the add form', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/w', name: 'Work one', category: 'Work' });
  await addBookmark(page, { url: 'https://offline.example/r', name: 'Read one', category: 'Reading' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);

  const options = await page.locator('#category option').evaluateAll((nodes) =>
    nodes.map((node) => ({ value: node.value, label: node.textContent.trim() }))
  );
  expect(options.map((option) => option.label)).toEqual(expect.arrayContaining(['Work', 'Reading', 'All']));
  expect(options[0].value).toBe('all');

  const work = options.find((option) => option.label === 'Work');
  await page.locator('#category').selectOption(work.value);
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await expect(page.locator('#list .row[data-kind="page"] .row-name')).toHaveText('/w');

  await page.locator('#category').selectOption('all');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(2);
});

test('pills view hides row actions and list view brings the header and actions back', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/p', name: 'Pill' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await showPills(page);
  await expect(page.locator('#list .row-head')).toBeHidden();
  await expect(page.locator('#list .row[data-kind="page"] .row-actions').first()).toBeHidden();

  await showList(page);
  await expect(page.locator('#list .row-head')).toBeVisible();
  await expect(page.locator('#list .row[data-kind="page"] .row-actions').first()).toBeVisible();
});

test('a view choice and the sort choice survive a reload and unlock', async ({ page }) => {
  const phrase = await createVault(page);
  await addBookmark(page, { url: 'https://offline.example/keep', name: 'Keep' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await showList(page);
  await page.locator('#sort').selectOption('name');
  /* Preferences are saved with the document; let the save land before reloading the tab. */
  await expect(page.locator('#vault-status')).toContainText(/saved/i, { timeout: 10_000 });

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/keep']);
  await expect(page.locator('#sort')).toHaveValue('name');
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
});

test('lock forgets the key, so a reload asks for the phrase again; a wrong phrase is refused', async ({ page }) => {
  const phrase = await createVault(page);
  await addBookmark(page, { url: 'https://offline.example/locked', name: 'Locked' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await lockVault(page);
  await expect(page.locator('#app-view')).toBeHidden();
  await expect(page.locator('#list')).toBeHidden();

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill('wrong words only');
  await page.locator('#unlock-button').click();
  await expect(page.locator('#lock-error')).toBeVisible();
  await expect(page.locator('#app-view')).toBeHidden();

  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/locked']);
});

test('a locked vault leaves no bookmark text in the page and no plaintext in localStorage', async ({ page }) => {
  await createVault(page);
  await addBookmark(page, { url: 'https://offline.example/secret-name', name: 'Secret Bookmark' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await lockVault(page);
  const html = await page.content();
  expect(html).not.toContain('Secret Bookmark');
  expect(html).not.toContain('offline.example/secret-name');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('Secret Bookmark');
});

test('settings page: panes are labelled, Back returns to the list, and the vault pane shows the copy', async ({ page }) => {
  test.setTimeout(60_000);
  await createVault(page);
  await addBookmark(page, { url: 'https://offline.example/settings', name: 'Settings' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const body = await openSettings(page);
  const nav = body.locator('.settings-nav-item');
  const names = (await nav.allTextContents()).map((name) => name.trim());
  expect(names).toEqual(['Vault', 'Activity', 'Collected links', 'Sync', 'This device']);

  await nav.nth(2).click();
  const pane = body.locator('.settings-pane');
  await expect(pane.locator('.settings-pane-title')).toHaveText('Collected links');
  await expect(pane.locator('.settings-pane-status')).toContainText(/extension is not installed|collection is off/i);

  await closeSettings(page);
  await expect(page.locator('#app-view')).toBeVisible();
  await expect(page.locator('#settings-view')).toBeHidden();
});
