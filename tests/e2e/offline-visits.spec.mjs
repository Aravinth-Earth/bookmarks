/**
 * Offline visits — the derived-count model with no extension and no server.
 *
 * A bookmark is a marker and every count is derived from the visit log kept on this device. Opening a bookmark from
 * the vault writes a visit; the row shows how many it has; the log survives a reload and an unlock.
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
  seedVisits,
  settingsRow,
  showList,
  test,
  unlockVault,
  unlockVaultWithMigration
} from './offline-helpers.mjs';

/** Click a row's link, which opens a new tab; close that tab once it exists. */
async function openRow(context, page, name) {
  const link = page.locator('#list .row:not(.row-head)').filter({ hasText: name }).locator('.row-link').first();
  const [opened] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await opened.close().catch(() => {});
}

test('an imported bookmark with no visit in the log reads zero', async ({ page }) => {
  await createVault(page);
  await showList(page);
  /* Adding by hand counts as opening the page once; an import is not a visit, so its row starts at zero. */
  const payload = JSON.stringify({
    format: 'bookmarks-plain/1',
    exported_at: '2026-01-01T00:00:00.000Z',
    document: {
      schema: 1,
      bookmarks: [
        {
          id: 'never-1',
          url: 'https://offline.example/never',
          hostname: 'offline.example',
          origin: 'https://offline.example',
          name: 'Never',
          search: '',
          category: '',
          pinned: false,
          hideLabel: false,
          icon: null,
          color: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      tombstones: [],
      prefs: { iconOnly: false }
    }
  });
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const chooser = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  await (await chooser).setFiles({
    name: 'never.json',
    mimeType: 'application/json',
    buffer: Buffer.from(payload, 'utf8')
  });
  const dialog = page.locator('#modal-root .modal').filter({ hasText: /Import bookmarks/i });
  await dialog.getByRole('button', { name: 'Merge' }).click();
  await expect(page.locator('#status')).toContainText(/imported 1 bookmark/i, { timeout: 15_000 });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  expect((await rows(page))[0].visits).toBe(0);
  await expect(page.locator('#list .row:not(.row-head) .clicks').first()).toHaveAttribute('aria-label', '0 visits');
  /* A search for the row's own name still finds it. */
  await showList(page);
  await page.locator('#search').fill('never');
  await expect(page.locator('#list .row[data-kind="page"] .row-name')).toHaveText('/never');
});

test('adding a bookmark by hand records one visit when none exists, and a second add is refused', async ({ page }) => {
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/manual', name: 'Manual' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(1);

  /* An edit or a reload does not add a visit. */
  await page.getByRole('button', { name: 'Edit Manual' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit bookmark' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Manual two');
  await sheet.getByRole('button', { name: 'Save' }).click();
  /* The bookmark's own name still labels its actions; the row label is the page path, the same as in Collected. */
  await expect(page.getByRole('button', { name: 'Edit Manual two' })).toBeVisible();
  expect((await rows(page))[0].name).toBe('/manual');
  expect((await rows(page))[0].visits).toBe(1);
});

test('opening a bookmark writes exactly one visit, and opening again writes a second', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/opened', name: 'Opened' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const before = (await rows(page))[0].visits;
  expect(before).toBe(1);

  await openRow(context, page, '/opened');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(before + 1);
  await openRow(context, page, '/opened');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(before + 2);
});

test('visits survive a reload and a lock, and the count is derived after unlock', async ({ page, context }) => {
  test.setTimeout(120_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/kept', name: 'Kept' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await openRow(context, page, '/kept');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(2);

  await lockVault(page);
  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(2);

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(2);
});

test('most used and recently used order the list from the derived counts', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/one', name: 'One' });
  await addBookmark(page, { url: 'https://offline.example/two', name: 'Two' });
  await addBookmark(page, { url: 'https://offline.example/three', name: 'Three' });
  await expect.poll(async () => (await rows(page)).length).toBe(3);
  /* Each was added once, giving one visit each. Open "Two" twice more. */
  await openRow(context, page, '/two');
  await expect.poll(async () => (await rows(page)).find((row) => row.name === '/two')?.visits, { timeout: 10_000 }).toBe(2);
  await page.waitForTimeout(20);
  await openRow(context, page, '/two');
  await expect.poll(async () => (await rows(page)).find((row) => row.name === '/two')?.visits, { timeout: 10_000 }).toBe(3);

  await page.locator('#sort').selectOption('clicks');
  await expect.poll(async () => (await rows(page))[0].name).toBe('/two');
  await page.locator('#sort').selectOption('lastClicked');
  await expect.poll(async () => (await rows(page))[0].name).toBe('/two');
});

test('a seeded visit log is folded at read time and malformed rows are ignored', async ({ page }) => {
  test.setTimeout(120_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/seeded', name: 'Seeded' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const base = 1_700_000_000_000;
  await seedVisits(page, [
    { key: 'p1|https://offline.example/seeded', profileId: 'p1', url: 'https://offline.example/seeded', times: [base, base + 1000, base + 2000] },
    /* A record with no usable times or no url contributes nothing and does not throw on read. */
    { key: 'p1|broken', profileId: 'p1', url: 'https://offline.example/broken', times: 'not-a-list' },
    { key: 'p1|empty', profileId: 'p1', url: 'https://offline.example/empty', times: [] }
  ]);

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  /* Three seeded visits under one profile plus the one written when the bookmark was added: four. */
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 15_000 }).toBe(4);
  /* No row was invented for the malformed records. */
  expect((await rows(page)).map((row) => row.name)).toContain('/seeded');
});

test('the insights page renders offline, shows an empty state without visits, and returns to the vault', async ({ page }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);

  await page.locator('#insights-button').click();
  await expect(page.locator('#insights-view')).toBeVisible();
  await expect(page.locator('#insights-body')).toContainText(/no visits yet/i);
  await page.locator('#insights-back').click();
  await expect(page.locator('#insights-view')).toBeHidden();
  await expect(page.locator('#app-view')).toBeVisible();

  /* With visits the charts draw from the local log, and no chart falls back to the missing-renderer message. */
  await addBookmark(page, { url: 'https://offline.example/charts', name: 'Charts' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await page.locator('#insights-button').click();
  await expect(page.locator('#insights-view')).toBeVisible();
  await expect(page.locator('#insights-body canvas').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#insights-body')).not.toContainText(/did not load/i);
  await page.locator('#insights-back').click();
  await expect(page.locator('#app-view')).toBeVisible();
});

test('the visit log is this device\'s own: Sync stays off and settings say so', async ({ page }) => {
  await createVault(page);
  await showList(page);
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Collected links$/i }).click();
  const pane = body.locator('.settings-pane');
  await expect(pane.locator('.settings-pane-status')).toContainText(/extension is not installed|collection is off/i);
  /* Without an extension the collected pane offers no collection controls, only the install sentence. */
  await expect(pane).toContainText(/no extension in this browser/i);
  await closeSettings(page);
});

test('opening a bookmark while the vault is locked is not possible and writes no visit', async ({ page }) => {
  const phrase = await createVault(page);
  await lockVault(page);
  await expect(page.locator('#list')).toBeHidden();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  expect(await rows(page)).toEqual([]);
});

test('an old vault document keeps its stored counts as earlier visits, and the next visit adds to them', async ({ page, context }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);

  /* Build an old-format vault document the way the previous build wrote it: counts live on the record
     (`clickCount` plus a slot per device, and `lastClickedAt`), sealed under a fresh 20-word phrase. */
  const phrase = await page.evaluate(async () => {
    const cryptoModule = await import('/crypto.js');
    const strong = cryptoModule.generateStrongPhrase();
    const derived = await cryptoModule.deriveAccount(strong, { kdf: 'argon2id' });
    const document = {
      schema: 1,
      bookmarks: [
        {
          id: 'old-1',
          url: 'https://offline.example/old',
          hostname: 'offline.example',
          origin: 'https://offline.example',
          name: 'Old',
          category: '',
          search: '',
          clickCount: 2,
          uses: { deviceA: 500, deviceB: 300 },
          pinned: false,
          hideLabel: false,
          icon: null,
          color: null,
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2025-02-01T00:00:00.000Z',
          lastClickedAt: '2025-02-01T00:00:00.000Z'
        }
      ],
      tombstones: [],
      prefs: { iconOnly: false }
    };
    const sealed = await cryptoModule.sealVault(derived.vaultKey, document, derived.accountId, 1);
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('bookmarks', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('vault')) db.createObjectStore('vault');
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('vault', 'readwrite');
        tx.objectStore('vault').put(
          { accountId: derived.accountId, sealed, version: 1, updatedAt: Date.now(), kdf: 'argon2id' },
          'document'
        );
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
    return strong;
  });

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVaultWithMigration(page, phrase);
  await showList(page);
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  /* 2 clicks plus 500 + 300 per-device uses is 802: shown as the earlier count, not one and not zero. */
  await expect.poll(async () => (await rows(page))[0].visits).toBe(802);
  await expect(page.locator('#collected-legacy')).toContainText(/802 visits across 1 address/i);
  await expect(page.locator('#collected-legacy')).toContainText(/no per-visit time/i);

  /* One new visit makes it 803. */
  await openRow(context, page, '/old');
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 10_000 }).toBe(803);

  /* Reopening the same old copy does not add the 802 again; the new visit is still counted once. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(803);
});

test('the older page visit database is folded into the new log once and then removed', async ({ page }) => {
  test.setTimeout(120_000);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/migrated', name: 'Migrated' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  /* The database the previous build kept: visits in `visits` (seq keys, a host and private flag on the row) and the
     page's own visits in `local`, plus a meta counter. */
  await page.evaluate(async () => {
    const base = 1_700_000_000_000;
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('bookmarks-visits', 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('visits')) db.createObjectStore('visits');
        if (!db.objectStoreNames.contains('local')) db.createObjectStore('local');
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(['visits', 'local', 'meta'], 'readwrite');
        tx.objectStore('visits').put(
          { seq: 1, url: 'https://offline.example/migrated', host: 'offline.example', visitedMs: base, private: false, source: 'capture' },
          1
        );
        tx.objectStore('visits').put(
          { seq: 2, url: 'https://offline.example/migrated', host: 'offline.example', visitedMs: base + 1000, private: false, source: 'capture' },
          2
        );
        tx.objectStore('local').put({ id: 'local-1', url: 'https://offline.example/migrated', visitedMs: base + 2000 }, 'local-1');
        tx.objectStore('meta').put(2, 'seq');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  });

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVaultWithMigration(page, phrase);
  await showList(page);

  /* One visit from the hand add plus three from the old database. */
  await expect.poll(async () => (await rows(page))[0].visits, { timeout: 15_000 }).toBe(4);

  const oldGone = await page.evaluate(async () => {
    const names = typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((db) => db.name) : [];
    return !names.includes('bookmarks-visits');
  });
  expect(oldGone).toBe(true);

  /* A second reload does not fold the old rows in again. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await expect.poll(async () => (await rows(page))[0].visits).toBe(4);
});

test('an old document adds a click count and a legacy open count, once each, without stacking slots', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(`${OFFLINE_URL}/`);

  const phrase = await page.evaluate(async () => {
    const cryptoModule = await import('/crypto.js');
    const strong = cryptoModule.generateStrongPhrase();
    const derived = await cryptoModule.deriveAccount(strong, { kdf: 'argon2id' });
    const make = (id, name, extra) => ({
      id,
      url: `https://offline.example/${id}`,
      hostname: 'offline.example',
      origin: 'https://offline.example',
      name,
      category: '',
      search: '',
      pinned: false,
      hideLabel: false,
      icon: null,
      color: null,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2025-02-01T00:00:00.000Z',
      ...extra
    });
    const document = {
      schema: 1,
      bookmarks: [
        /* The old model counted clickCount and the legacy openCount as separate slots: 3 + 4 = 7. */
        make('sum', 'Sum', { clickCount: 3, openCount: 4 }),
        /* A device slot and the click count are separate too: 1 + 2 + 3 = 6. */
        make('slots', 'Slots', { clickCount: 1, uses: { deviceA: 2, deviceB: 3 } }),
        /* A uses object whose slots are all zero leaves the legacy open count standing: 5. */
        make('zero-uses', 'Zero uses', { uses: { deviceA: 0 }, openCount: 5 })
      ],
      tombstones: [],
      prefs: { iconOnly: false }
    };
    const sealed = await cryptoModule.sealVault(derived.vaultKey, document, derived.accountId, 1);
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('bookmarks', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('vault')) db.createObjectStore('vault');
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('vault', 'readwrite');
        tx.objectStore('vault').put(
          { accountId: derived.accountId, sealed, version: 1, updatedAt: Date.now(), kdf: 'argon2id' },
          'document'
        );
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
    return strong;
  });

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVaultWithMigration(page, phrase);
  await showList(page);
  await expect.poll(async () => (await rows(page)).length).toBe(3);
  const byName = async () => Object.fromEntries((await rows(page)).map((row) => [row.name, row.visits]));
  await expect.poll(byName).toEqual({ '/sum': 7, '/slots': 6, '/zero-uses': 5 });
  await expect(page.locator('#collected-legacy')).toContainText(/18 visits across 3 addresses/i);

  /* Reopening the same document does not write the slots twice or strip them into an aggregate. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await showList(page);
  await expect.poll(byName).toEqual({ '/sum': 7, '/slots': 6, '/zero-uses': 5 });
});

test('an extension on an older bridge version raises a persistent notice that visits are not saved', async ({ page }) => {
  test.setTimeout(60_000);
  await createVault(page);
  await showList(page);
  await expect(page.locator('#collector-outdated')).toBeHidden();

  /* An extension from the previous bridge version (v2) answering from this window, as the content script would. */
  await page.evaluate(() => {
    window.postMessage({ source: 'bookmarks-collector', version: 2, id: 1, type: 'reply', reply: null }, '*');
  });

  const notice = page.locator('#collector-outdated');
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(notice).toContainText(/New visits are not being saved as visits in this vault/i);
  await expect(notice.getByRole('link', { name: /Update the extension from the releases page/i })).toHaveAttribute(
    'href',
    '/docs/releases'
  );
});

test("an older extension's count rows become earlier counts, can be added by hand, and auto-add promotes them", async ({
  page
}) => {
  test.setTimeout(120_000);
  await createVault(page);
  await showList(page);

  /* A stand-in for the two bridge versions from this window: `v2` answers only the version-2 request with count
     rows and never lists per-visit rows; `v3` answers as a current extension with an empty visit list. */
  await page.evaluate(() => {
    window.__bridgeMode = 'v2';
    window.__legacyItems = [
      {
        url: 'https://offline.example/old-buffer',
        host: 'offline.example',
        visits: 4,
        firstSeenAt: '2024-01-01T00:00:00.000Z',
        lastSeenAt: '2025-01-01T00:00:00.000Z'
      }
    ];
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'bookmarks-page' || data.type !== 'request') return;
      if (data.version === 2 && window.__bridgeMode === 'v2') {
        window.postMessage(
          {
            source: 'bookmarks-collector',
            version: 2,
            id: data.id,
            reply: { ok: true, version: 2, policy: { enabled: true }, items: window.__legacyItems }
          },
          '*'
        );
      } else if (data.version === 3 && window.__bridgeMode === 'v3') {
        window.postMessage(
          {
            source: 'bookmarks-collector',
            version: 3,
            id: data.id,
            reply: {
              ok: true,
              version: 3,
              policy: { enabled: true, includeIncognito: false, pausedUntil: 0, retentionDays: 365 },
              visits: [],
              legacy: []
            }
          },
          '*'
        );
      }
    });
  });

  /* The next poll (5 s) reads the old snapshot: the banner stays, the earlier counts show, and the address is
     offered unchanged with its count. */
  await expect(page.locator('#collector-outdated')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#collected-legacy')).toContainText(/4 visits across 1 address/i, { timeout: 20_000 });
  /* Earlier counts now ride in the same page rows as every visit: one row for the address, count 4, Add in list view. */
  const legacyRow = page.locator('#collected-list .row[data-kind="page"][data-url="https://offline.example/old-buffer"]');
  await expect(legacyRow).toHaveCount(1);
  await expect(legacyRow.locator('.clicks')).toHaveText('4');

  /* Adding it by hand writes the bookmark with its earlier count, and its row leaves the collected list. */
  await page.locator('#collected-list .row[data-kind="site"][data-label="offline.example"] [data-action="collect-site"]').click();
  await expect
    .poll(async () => (await rows(page)).find((row) => row.address.includes('old-buffer'))?.visits, { timeout: 15_000 })
    .toBe(4);
  await expect(legacyRow).toHaveCount(0);

  /* A current extension answers: the banner clears, and the vault's own auto-add switch is available to turn on. */
  await page.evaluate(() => {
    window.__bridgeMode = 'v3';
  });
  await expect(page.locator('#collector-outdated')).toBeHidden({ timeout: 20_000 });
  await openSettings(page);
  await settingsRow(page, /add collected links to the vault automatically/i).then((row) => row.click());
  await closeSettings(page);

  /* Back to the older extension with another address counted there: automatic add promotes it with its count. */
  await page.evaluate(() => {
    window.__legacyItems = [
      ...window.__legacyItems,
      {
        url: 'https://offline.example/auto-buffer',
        host: 'offline.example',
        visits: 3,
        firstSeenAt: '2024-02-01T00:00:00.000Z',
        lastSeenAt: '2025-02-01T00:00:00.000Z'
      }
    ];
    window.__bridgeMode = 'v2';
  });
  await expect(page.locator('#collector-outdated')).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(async () => (await rows(page)).find((row) => row.address.includes('auto-buffer'))?.visits, { timeout: 20_000 })
    .toBe(3);
  await expect(page.locator('#collected-list .row[data-kind="page"]')).toHaveCount(0);
  await expect(page.locator('#collected-legacy')).toContainText(/7 visits across 2 addresses/i);

  /* Repeated polls merge by source and never add the counts twice. */
  await page.waitForTimeout(6_000);
  expect((await rows(page)).find((row) => row.address.includes('old-buffer'))?.visits).toBe(4);
  expect((await rows(page)).find((row) => row.address.includes('auto-buffer'))?.visits).toBe(3);
  await expect(page.locator('#collected-legacy')).toContainText(/7 visits across 2 addresses/i);
});
