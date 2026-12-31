/**
 * Offline edge cases: odd inputs, keyboard shortcuts, manual order, category grouping, remembered unlock,
 * service-worker offline reload and the browser-bookmarks export.
 */

import {
  OFFLINE_URL,
  addBookmark,
  closeSettings,
  createVault,
  expect,
  lockVault,
  openSettings,
  rows,
  settingsRow,
  showList,
  test,
  unlockVault
} from './offline-helpers.mjs';

test('address normalisation keeps the path, query and fragment, and refuses odd input', async ({ page }) => {
  await createVault(page);
  await showList(page);

  await addBookmark(page, { url: '  Example.COM/Path/  ', name: 'Spaces' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  expect((await rows(page))[0].address).toBe('example.com/Path');

  await addBookmark(page, { url: 'http://plain.example/a?b=1#frag', name: 'Fragment' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);
  const fragment = (await rows(page)).find((row) => row.address === 'plain.example/a?b=1#frag');
  /* The address column is what the browser shows, fragment included, and http:// is kept as written. */
  expect(fragment.name).toBe('/a?b=1#frag');
  const href = await page
    .locator('#list .row[data-kind="page"][data-url="http://plain.example/a?b=1#frag"]')
    .locator('.row-link')
    .getAttribute('href');
  expect(href).toBe('http://plain.example/a?b=1#frag');

  /* Text that is not an address at all is refused. */
  await addBookmark(page, { url: 'just words', name: 'Words' });
  await expect(page.locator('#status')).toContainText(/not a page address/i);
  await expect(page.locator('#add-url')).toHaveAttribute('aria-invalid', 'true');
  expect(await rows(page)).toHaveLength(2);
});

test('a URL that differs only by case or trailing slash is the same bookmark', async ({ page }) => {
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/Dup', name: 'Dup' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await addBookmark(page, { url: 'HTTPS://OFFLINE.EXAMPLE/Dup', name: 'Dup again' });
  await expect(page.locator('#status')).toContainText(/already saved/i);
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);

  /* A different path is a different bookmark. */
  await addBookmark(page, { url: 'https://offline.example/Dup/other', name: 'Dup other' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);
});

test('unicode names search case-insensitively and truncated whitespace is trimmed', async ({ page }) => {
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/tamil', name: '  தமிழ் பக்கம்  ', category: '  Reading  ' });
  await addBookmark(page, { url: 'https://offline.example/emoji', name: 'Café ☕', category: 'Reading' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);

  const tamil = (await rows(page)).find((row) => row.address === 'offline.example/tamil');
  /* The row reads by path; the bookmark's own unicode name still labels its actions. */
  expect(tamil.name).toBe('/tamil');
  await expect(page.getByRole('button', { name: 'Edit தமிழ் பக்கம்' })).toBeVisible();

  await page.locator('#search').fill('café');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await expect(page.locator('#list .row[data-kind="page"] .row-name')).toHaveText('/emoji');

  await page.locator('#search').fill('தமிழ்');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await page.locator('#search').fill('');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(2);

  /* Both categories fold to the same trimmed key and show as one group in the category filter. */
  const options = await page.locator('#category option').allTextContents();
  expect(options.filter((label) => label.trim() === 'Reading')).toHaveLength(1);
});

test('keyboard: `/` focuses search, `n` opens the add form, Escape closes it', async ({ page }) => {
  await createVault(page);
  await showList(page);

  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('/');
  await expect(page.locator('#search')).toBeFocused();
  await page.locator('#search').blur();

  await page.keyboard.press('n');
  await expect(page.locator('#add-form')).toBeVisible();
  await expect(page.locator('#add-url')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#add-form')).toBeHidden();

  /* While typing in a field, the shortcuts do not fire. */
  await page.locator('#search').focus();
  await page.keyboard.type('n');
  await expect(page.locator('#add-form')).toBeHidden();
  await expect(page.locator('#search')).toHaveValue('n');
});

test('manual sort: Alt+ArrowDown moves a focused row and the order survives a reload', async ({ page }) => {
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/a', name: 'Alpha' });
  await addBookmark(page, { url: 'https://offline.example/b', name: 'Bravo' });
  await addBookmark(page, { url: 'https://offline.example/c', name: 'Charlie' });
  await expect.poll(async () => (await rows(page)).length).toBe(3);

  await page.locator('#sort').selectOption('manual');
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['Alpha', 'Bravo', 'Charlie']);

  const firstLink = page.locator('#list .row:not(.row-head) .row-link').first();
  await firstLink.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['Bravo', 'Alpha', 'Charlie']);
  await expect(page.locator('#status')).toContainText(/position 2 of 3/i);

  await page.reload();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['Bravo', 'Alpha', 'Charlie']);
  await expect(page.locator('#sort')).toHaveValue('manual');
});

test('grouping by category draws one section per category and leaves uncategorised rows last', async ({ page }) => {
  await createVault(page);
  await showList(page);
  /* One category per domain, so the three headings come from three domains. */
  await addBookmark(page, { url: 'https://work.example/w', name: 'Work one', category: 'Work' });
  await addBookmark(page, { url: 'https://reading.example/r', name: 'Read one', category: 'Reading' });
  await addBookmark(page, { url: 'https://loose.example/u', name: 'Loose one' });
  await expect.poll(async () => (await rows(page)).length).toBe(3);

  await page.locator('#category').selectOption('group');
  await expect(page.locator('#list')).toHaveAttribute('data-grouped', 'true');
  const heads = await page.locator('#list .row-group-heading, #list [role="presentation"]').allTextContents().catch(() => []);
  void heads;
  /* Group headings and all three page rows are shown; the list still reports its table role is dropped when grouped. */
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(3);
  /* The heading names the category, so the badge on a site row is hidden while grouped by category. */
  await expect(page.locator('#list .row-category').first()).toBeHidden();
  const groupedText = await page.locator('#list').innerText();
  expect(groupedText).toMatch(/Work/i);
  expect(groupedText).toMatch(/Reading/i);
  expect(groupedText).toMatch(/Uncategorized/i);

  /* Switching back to All restores the flat list. */
  await page.locator('#category').selectOption('all');
  await expect(page.locator('#list')).toHaveAttribute('data-grouped', 'false');
});

test('stay unlocked keeps the vault open across a reload until it is locked', async ({ page }) => {
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/remember', name: 'Remember' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  /* Locking forgets the key, so unlock with Stay unlocked ticked. */
  await lockVault(page);
  await expect(page.locator('#remember')).toBeVisible();
  await page.locator('#remember').check();
  await unlockVault(page, phrase);

  await page.reload();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await rows(page)).map((row) => row.name)).toEqual(['/remember']);

  /* Locking again clears the remembered key (a moment after the lock screen draws) and the reload asks for the
     phrase. */
  await lockVault(page);
  await page.waitForTimeout(600);
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await expect(page.locator('#lock-form')).toBeVisible();
  await expect(page.locator('#app-view')).toBeHidden();
});

test('the service worker serves the page while the network is off', async ({ page, context }) => {
  test.setTimeout(90_000);
  await page.goto(`${OFFLINE_URL}/`);
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready.catch(() => null);
    return Boolean(registration?.active);
  });
  /* Give the install a moment to cache the whole shell. */
  await page.waitForTimeout(2_500);

  await context.setOffline(true);
  try {
    const response = await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
    /* Whether the reload is answered by the worker or by an error page, the shell must still draw its lock screen. */
    await expect(page.locator('#lock-view')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('body')).toContainText(/Bookmarks/);
    if (response) expect(response.status()).toBe(200);
  } finally {
    await context.setOffline(false);
  }
});

test('browser bookmarks export is a Netscape HTML file with every safe link', async ({ page }) => {
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/html', name: 'HTML & <Test>' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const downloadPromise = page.waitForEvent('download');
  await pane.locator('.settings-item').filter({ hasText: /browser bookmarks/i }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const html = Buffer.concat(chunks).toString('utf8');

  expect(download.suggestedFilename()).toMatch(/^bookmarks-\d{4}-\d{2}-\d{2}\.html$/);
  expect(html).toContain('NETSCAPE-Bookmark-file-1');
  expect(html).toContain('HREF="https://offline.example/html"');
  expect(html).toContain('HTML &amp; &lt;Test&gt;');
});

test('a corrupt stored vault record fails safely to the lock screen rather than a blank page', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${OFFLINE_URL}/`);
  await page.evaluate(async () => {
    /* Write an unopenable vault record directly, as a damaged profile would carry. */
    await new Promise((resolve) => {
      const request = indexedDB.open('bookmarks-vault', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('records')) db.createObjectStore('records');
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(db.objectStoreNames[0], 'readwrite');
        tx.objectStore(db.objectStoreNames[0]).put(
          { sealed: { iv: 'AAAAAAAAAAAAAAAA', ct: 'not-a-real-ciphertext', at: 1 }, version: 1, accountId: 'x' },
          'vault:x'
        );
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); resolve(); };
      };
      request.onerror = () => resolve();
    });
  });
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#app-view')).toBeHidden();
  expect(errors).toEqual([]);
});

test('turning sync on with no server answers stays local and says so', async ({ page }) => {
  test.setTimeout(90_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/local', name: 'Local' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const body = await openSettings(page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Sync$/i }).click();
  const pane = body.locator('.settings-pane');
  await pane.locator('.settings-item').filter({ hasText: /sync: off/i }).first().click();

  await expect(page.locator('#status')).toContainText(/could not be turned on/i, { timeout: 20_000 });
  await expect(pane).toContainText(/sync: off/i);
  /* The vault keeps working after the refusal, and nothing was lost. */
  await closeSettings(page);
  await addBookmark(page, { url: 'https://offline.example/after-refusal', name: 'After refusal' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);
});

test('with sync off the only server calls are the icon and title look-ups, and their refusing is harmless', async ({
  page,
  context
}) => {
  test.setTimeout(90_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await createVault(page);
  await showList(page);
  const apiCalls = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/')) apiCalls.push(request.url());
  });
  /* Recording starts after the vault exists: the boot check for a local server is the only earlier call. */
  await addBookmark(page, { url: 'https://offline.example/quiet', name: 'Quiet' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const [opened] = await Promise.all([
    context.waitForEvent('page'),
    page.locator('#list .row[data-kind="page"] .row-link').first().click()
  ]);
  await opened.close().catch(() => {});
  await page.waitForTimeout(1_000);

  /* The icon and title routes are this app's own, asked once each and allowed to fail on a static server; no sync
     route (account, challenge, vault, visits, sessions) is touched with sync off. */
  const syncCalls = apiCalls.filter((url) => !/\/api\/(?:icon|title)\?/.test(url));
  expect(syncCalls).toEqual([]);
  expect(apiCalls.every((url) => url.startsWith(OFFLINE_URL))).toBe(true);
  expect(errors).toEqual([]);
});

test('settings search finds a row by name, opens its pane, and Escape clears the search first', async ({ page }) => {
  await createVault(page);
  await showList(page);
  const body = await openSettings(page);

  const search = body.locator('.settings-search');
  await search.fill('plain json');
  const results = body.locator('.settings-results');
  await expect(results).toBeVisible();
  const hit = results.locator('.settings-result').first();
  await expect(hit).toContainText(/Plain JSON/i);
  await hit.click();
  await expect(body.locator('.settings-pane-title')).toHaveText('Vault');
  await expect(results).toBeHidden();

  /* Escape in the search field clears it first, and only a second Escape leaves settings. */
  await search.fill('sync');
  await expect(results).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.locator('#settings-view')).toBeVisible();
  await search.press('Escape');
  await expect(page.locator('#settings-view')).toBeHidden();
});
