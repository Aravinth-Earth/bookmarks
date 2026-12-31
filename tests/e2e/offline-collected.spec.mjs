/**
 * Offline collection flows — the companion extension against the local vault, with no server anywhere.
 *
 * The extension is the development build pointed at the static origin; pages it visits are mocked by
 * Playwright. These tests drive fold levels, derived counts, auto-add, pause, clear and the legacy block.
 */

import {
  addBookmark,
  closeSettings,
  collectedRows,
  createVault,
  enableCollection,
  expect,
  openSettings,
  settingsItem,
  test,
  vaultRows,
  visit
} from './fixtures.mjs';
import { OFFLINE_URL, completeMigration, dismissFirstRun, showList, unlockVault } from './offline-helpers.mjs';

/** Visit three pages across two sites and wait for the section to show them. */
async function visitSample(context) {
  await visit(context, '/pricing');
  await visit(context, '/pricing');
  await visit(context, '/docs/start');
  await visit(context, '/blog/post');
}

test('collection off by default; turning it on fills the section with the three fold levels', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);

  await visit(context, '/while-off');
  await page.waitForTimeout(2_500);
  await expect(page.locator('#collected')).toBeHidden();

  await enableCollection(page);
  await visitSample(context);
  await expect(page.locator('#collected')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });
  /* Visits arrive as the extension reports them: let the sample settle before the folds are compared, so the
     first fold does not capture a total that grows a paint later. */
  await page.waitForTimeout(1_500);

  const levels = await page.locator('#group-level option').evaluateAll((nodes) => nodes.map((n) => n.value));
  expect(levels).toEqual(['pages', 'hosts', 'domains']);

  /* The default fold is pages: a site row (depth 0) followed by its page rows. */
  await expect.poll(async () => (await collectedRows(page)).some((row) => row.kind === 'page'), { timeout: 30_000 }).toBe(true);
  const pages = await collectedRows(page);
  expect(pages.map((row) => row.depth)[0]).toBe(0);
  expect(pages.every((row) => [0, 1, 2].includes(row.depth))).toBe(true);
  expect(pages.filter((row) => row.kind === 'page').every((row) => row.depth >= 1)).toBe(true);

  /* Switching to domains folds every row to the site grain and loses no visits. Each fold is polled for its shape
     and its total together: a snapshot that lands mid-switch can draw a subset for one paint. */
  const totalOf = (list, maxDepth = 0) =>
    list.filter((row) => row.depth <= maxDepth).reduce((sum, row) => sum + row.visits, 0);

  await page.locator('#group-level').selectOption('domains');
  let domainTotal = -1;
  await expect
    .poll(async () => {
      const list = await collectedRows(page);
      if (list.length === 0 || !list.every((row) => row.depth === 0)) return -1;
      domainTotal = list.reduce((sum, row) => sum + row.visits, 0);
      return domainTotal;
    })
    .toBeGreaterThan(0);

  /* Switching to hosts folds to sites and subdomains: no depth 2 rows, and the site totals are the same. */
  await page.locator('#group-level').selectOption('hosts');
  await expect
    .poll(async () => {
      const list = await collectedRows(page);
      return list.length > 0 && list.every((row) => row.depth <= 1) ? totalOf(list) : -1;
    })
    .toBe(domainTotal);

  /* Back to pages: the same total again, with the page rows back under their site. */
  await page.locator('#group-level').selectOption('pages');
  await expect
    .poll(async () => {
      const list = await collectedRows(page);
      return list.some((row) => row.kind === 'page') ? list.reduce((sum, row) => sum + row.visits, 0) : -1;
    })
    .toBe(domainTotal);
});

test('adding a collected row to the vault moves it there and keeps its derived visits', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await enableCollection(page);

  await visit(context, '/handoff');
  await visit(context, '/handoff');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });

  /* The per-row Add button lives in the list view; the pills view is for opening pages. */
  await page.locator('#view-toggle').click();
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');
  /* Add lives on the domain row: one press brings the whole site in. */
  await expect(page.locator('#collected-list .row[data-kind="page"][data-url="https://e2e.local/handoff"]')).toBeVisible();
  await page.locator('#collected-list .row[data-kind="site"][data-label="e2e.local"] [data-action="collect-site"]').click();
  await expect(page.locator('#collected-list .row:not(.row-head)')).toHaveCount(0, { timeout: 30_000 });

  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').length, { timeout: 15_000 }).toBe(1);
  /* The bookmark's row shows a count derived from the visit log, not a stored count. */
  await expect
    .poll(async () => (await vaultRows(page)).find((row) => row.kind === 'page').uses, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2);
});

test('auto-add saves each new visit as a vault bookmark while the page is open', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await enableCollection(page);

  const body = await openSettings(page);
  const row = await settingsItem(body, /add collected links to the vault automatically/i);
  await row.locator('input[type=checkbox]').click();
  await closeSettings(page);

  await visit(context, '/auto-added');
  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').length, { timeout: 30_000 }).toBe(1);
  await expect(page.locator('#collected-list .row:not(.row-head)')).toHaveCount(0, { timeout: 30_000 });
});

test('pausing collection stops new visits without clearing the list', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await enableCollection(page);

  await visit(context, '/before-pause');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });
  const before = (await collectedRows(page)).filter((row) => row.kind === 'page').length;

  const body = await openSettings(page);
  await body.locator('.settings-nav-item').filter({ hasText: /^Collected links$/i }).click();
  const pause = body.locator('.settings-pane .settings-choice').filter({ hasText: /pause collecting/i });
  await pause.locator('select').selectOption('15');
  await expect(page.locator('#status')).toContainText(/paused for 15 minutes/i);
  await closeSettings(page);

  await visit(context, '/during-pause');
  await page.waitForTimeout(4_000);
  const after = (await collectedRows(page)).filter((row) => row.kind === 'page');
  expect(after.length).toBe(before);
  expect(after.every((row) => !row.url.includes('during-pause'))).toBe(true);
});

test('clear collected links asks first, clears the buffer and leaves the vault bookmarks alone', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  /* The bookmark is on another site: a site kept by the vault absorbs its own collected visits now. */
  await addBookmark(page, { url: 'https://saved.example/keep-me', name: 'Keep me' });
  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').length).toBe(1);
  await enableCollection(page);

  await visit(context, '/clear-buffer');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });

  const body = await openSettings(page);
  await (await settingsItem(body, /clear collected links/i)).click();
  const confirm = page.locator('#modal-root').getByRole('button', { name: /^Clear$/ });
  await expect(confirm).toBeVisible();
  await confirm.click();

  await expect(page.locator('#status')).toContainText(/collected links cleared/i);
  await expect.poll(async () => (await collectedRows(page)).length, { timeout: 20_000 }).toBe(0);
  expect((await vaultRows(page)).filter((row) => row.kind === 'page').map((row) => row.name)).toEqual(['/keep-me']);
});

test('offline collection: every request the page makes stays on the local origin', async ({ page, context }) => {
  test.setTimeout(120_000);
  const external = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(OFFLINE_URL) && !/^(data|blob|about):/.test(url)) external.push(url);
  });

  await createVault(page);
  await enableCollection(page);
  await visit(context, '/origin-check');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2_000);
  expect(external).toEqual([]);
});

test('plain export carries the collected visits, and importing the file restores them', async ({ page, context }) => {
  test.setTimeout(150_000);
  await createVault(page);
  await enableCollection(page);

  await visit(context, '/exported');
  await visit(context, '/exported');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await collectedRows(page)).reduce((sum, row) => (row.kind === 'page' ? sum + row.visits : sum), 0)).toBe(2);

  /* Export through Settings -> Vault -> Advanced -> Plain JSON. */
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const vaultPane = body.locator('.settings-pane');
  const details = vaultPane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const downloadPromise = page.waitForEvent('download');
  await vaultPane.locator('.settings-item').filter({ hasText: /plain json/i }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const file = Buffer.concat(chunks).toString('utf8');
  const parsed = JSON.parse(file);
  expect(parsed.format).toBe('bookmarks-plain/2');
  expect(Array.isArray(parsed.history.visits)).toBe(true);
  const visits = [...parsed.history.visits, ...parsed.history.extension.visits].filter(
    (row) => row.url === 'https://e2e.local/exported'
  );
  expect(visits).toHaveLength(2);
  expect(visits.every((row) => Number.isFinite(row.visitedMs))).toBe(true);
  expect(JSON.stringify(parsed.history)).not.toContain('"uses"');

  /* Clear the collected list, then import the same file back. */
  await vaultPane.scrollIntoViewIfNeeded();
  const collectedNav = body.locator('.settings-nav-item').filter({ hasText: /^Collected links$/i });
  await collectedNav.click();
  await (await settingsItem(body, /clear collected links/i)).click();
  const confirm = page.locator('#modal-root').getByRole('button', { name: /^Clear$/ });
  await expect(confirm).toBeVisible();
  await confirm.click();
  /* Clearing closes settings and returns to the list. */
  await expect(page.locator('#settings-view')).toBeHidden();
  await expect.poll(async () => (await collectedRows(page)).length, { timeout: 20_000 }).toBe(0);

  /* Import: the file chooser is opened from the Vault pane's Advanced disclosure. */
  const reopened = await openSettings(page);
  await reopened.locator('.settings-nav-item').first().click();
  const pane = reopened.locator('.settings-pane');
  const adv = pane.locator('details.settings-more').first();
  if ((await adv.getAttribute('open')) === null) await adv.locator('summary').click();
  const chooserPromise = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: 'with-collected.json', mimeType: 'application/json', buffer: Buffer.from(file, 'utf8') });
  const dialog = page.locator('#modal-root .modal').filter({ hasText: /Import bookmarks/i });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Merge' }).click();

  await expect(page.locator('#status')).toContainText(/restored 2 collected links/i, { timeout: 30_000 });
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(async () => (await collectedRows(page)).reduce((sum, row) => (row.kind === 'page' ? sum + row.visits : sum), 0), {
      timeout: 30_000
    })
    .toBe(2);
});

test('a collected row can be dismissed from its own menu, and the vault is untouched', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await addBookmark(page, { url: 'https://saved.example/keep', name: 'Keep' });
  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').length).toBe(1);
  await enableCollection(page);

  await visit(context, '/dismiss-me');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });

  /* The row menu lives in the list view. */
  await page.locator('#view-toggle').click();
  await expect(page.locator('#list')).toHaveAttribute('data-view', 'list');

  /* Open the row's ⋯ menu; it takes focus and can be left with Escape. */
  await page.locator('#collected-list .row:not(.row-head) [data-action="more"]').first().click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  await page.locator('#collected-list .row[data-kind="page"][data-url="https://e2e.local/dismiss-me"] [data-action="more"]').click();
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: /remove from collected/i }).click();

  await expect(page.locator('#status')).toContainText(/removed .* from the collected list/i, { timeout: 15_000 });
  await expect.poll(async () => (await collectedRows(page)).length, { timeout: 20_000 }).toBe(0);
  await expect.poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').map((row) => row.name)).toEqual(['/keep']);
});

test('the migration sheet keeps extension visits through backup, verification and migration', async ({
  page,
  context
}) => {
  test.setTimeout(180_000);
  const phrase = await createVault(page);
  await enableCollection(page);
  await visit(context, '/ext-migrate');
  await visit(context, '/ext-migrate');
  await expect(page.locator('#collected-list .row:not(.row-head)').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_500);

  /* Replace the local vault with an old-format document for the same phrase: bookmark with 5 old uses. */
  await page.evaluate(
    async (words) => {
      const cryptoModule = await import('/crypto.js');
      const derived = await cryptoModule.deriveAccount(words, { kdf: 'argon2id' });
      const document = {
        schema: 1,
        bookmarks: [
          {
            id: 'old-ext',
            url: 'https://e2e.local/ext-migrate',
            hostname: 'e2e.local',
            origin: 'https://e2e.local',
            name: 'Ext migrate',
            category: '',
            search: '',
            pinned: false,
            hideLabel: false,
            icon: null,
            color: null,
            createdAt: '2024-01-01T00:00:00.000Z',
            updatedAt: '2025-02-01T00:00:00.000Z',
            clickCount: 5,
            lastClickedAt: '2025-02-01T00:00:00.000Z'
          }
        ],
        tombstones: [],
        prefs: {
          iconOnly: false,
          collector: {
            enabled: true,
            grouped: false,
            level: 'pages',
            retentionDays: 365,
            autoAdd: false,
            historyImportedAt: null
          }
        }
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
    },
    phrase
  );

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await completeMigration(page, { kind: 'sealed' });
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
  /* 5 old uses plus the 2 visits the extension still holds for this address: 7. */
  await expect.poll(async () => (await vaultRows(page)).find((row) => row.kind === 'page')?.uses, { timeout: 20_000 }).toBe(7);
  await expect(page.locator('#collected-legacy')).toContainText(/5 visits across 1 address/i);
});

test('the Add on a site row brings every collected page of that site into the vault at once', async ({ page, context }) => {
  test.setTimeout(120_000);
  await createVault(page);
  await enableCollection(page);
  await showList(page);

  await visit(context, '/site-add-one');
  await visit(context, '/site-add-two');
  await expect(page.locator('#collected-list .row[data-kind="page"]')).toHaveCount(2, { timeout: 30_000 });

  /* Add lives on the domain row only: pages and subdomains carry none. */
  await expect(page.locator('#collected-list .row[data-kind="page"] [data-action="collect-site"]')).toHaveCount(0);
  await expect(page.locator('#collected-list .row[data-kind="site"] [data-action="collect-site"]')).toHaveCount(1);

  await page.locator('#collected-list .row[data-kind="site"] [data-action="collect-site"]').click();
  await expect(page.locator('#collected')).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('#status')).toContainText(/added 2 links/i);
  await expect
    .poll(async () => (await vaultRows(page)).filter((row) => row.kind === 'page').map((row) => row.name).sort())
    .toEqual(['/site-add-one', '/site-add-two']);
});

test('both sections fold from their headings, and this device remembers it', async ({ page, context }) => {
  test.setTimeout(120_000);
  const phrase = await createVault(page);
  await addBookmark(page, { url: 'https://saved.example/one', name: 'One' });
  await enableCollection(page);
  await visit(context, '/fold-collected');
  await expect(page.locator('#collected-list .row[data-kind="site"]')).toHaveCount(1, { timeout: 30_000 });

  /* Fold the vault away: its body goes, the collected rows stay on screen. */
  await page.locator('#vault-toggle').click();
  await expect(page.locator('#vault-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#vault-body')).toBeHidden();
  await expect(page.locator('#collected-list .row[data-kind="site"]')).toBeVisible();

  /* Reload and unlock: the fold is this device's reading choice and is kept. */
  await page.reload();
  await unlockVault(page, phrase);
  await expect(page.locator('#vault-body')).toBeHidden();
  await expect(page.locator('#vault-toggle')).toHaveAttribute('aria-expanded', 'false');

  /* The collected section folds the same way, and opens again. */
  await page.locator('#collected-toggle').click();
  await expect(page.locator('#collected-body')).toBeHidden();
  await expect(page.locator('#collected-title')).toBeVisible();
  await page.locator('#collected-toggle').click();
  await expect(page.locator('#collected-body')).toBeVisible();
  await page.locator('#vault-toggle').click();
  await expect(page.locator('#vault-body')).toBeVisible();
});
