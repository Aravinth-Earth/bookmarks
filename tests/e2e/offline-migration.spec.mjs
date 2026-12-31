/**
 * The informed migration sheet over no network: explain, backup (sealed or plain) with confirmation, verify the saved
 * file against the vault and collected history, migrate with read-back checks, and the failure paths that keep every
 * old count and old visit intact.
 */

import {
  OFFLINE_URL,
  addBookmark,
  completeMigration,
  createVault,
  dismissFirstRun,
  downloadText,
  expect,
  rows,
  showList,
  test,
  unlockVault
} from './offline-helpers.mjs';

/** Build an old-format vault document (counts on the records) sealed under a fresh 20-word phrase and open it. */
async function seedOldVault(page, bookmarks) {
  return page.evaluate(async (entries) => {
    const cryptoModule = await import('/crypto.js');
    const strong = cryptoModule.generateStrongPhrase();
    const derived = await cryptoModule.deriveAccount(strong, { kdf: 'argon2id' });
    const document = {
      schema: 1,
      bookmarks: entries.map((entry) => ({
        id: entry.id,
        url: entry.url,
        hostname: new URL(entry.url).hostname,
        origin: new URL(entry.url).origin,
        name: entry.name,
        category: '',
        search: '',
        pinned: false,
        hideLabel: false,
        icon: null,
        color: null,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2025-02-01T00:00:00.000Z',
        ...(entry.clickCount === undefined ? {} : { clickCount: entry.clickCount }),
        ...(entry.uses === undefined ? {} : { uses: entry.uses }),
        ...(entry.openCount === undefined ? {} : { openCount: entry.openCount }),
        ...(entry.lastClickedAt === undefined ? {} : { lastClickedAt: entry.lastClickedAt })
      })),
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
  }, bookmarks);
}

/** Seed the old `bookmarks-visits` database with visits (seq-keyed in `visits`, page visits in `local`). */
async function seedOldVisitDb(page, visits) {
  await page.evaluate(async (entries) => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('bookmarks-visits', 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of ['visits', 'local', 'meta']) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(['visits', 'local', 'meta'], 'readwrite');
        entries.forEach((entry, index) => {
          if (entry.local) tx.objectStore('local').put(entry.row, entry.key);
          else tx.objectStore('visits').put(entry.row, index + 1);
        });
        tx.objectStore('meta').put(entries.length, 'seq');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  }, visits);
}

async function oldVisitDbExists(page) {
  return page.evaluate(async () => {
    if (typeof indexedDB.databases !== 'function') return null;
    return (await indexedDB.databases()).some((database) => database.name === 'bookmarks-visits');
  });
}

async function unlockToWizard(page, phrase) {
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  const dialog = page.locator('#modal-root .modal');
  await expect(dialog.getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible({ timeout: 30_000 });
  return dialog;
}

async function openListAfterMigration(page, dialog) {
  await expect(dialog.getByRole('button', { name: 'Open vault' })).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Open vault' }).click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
}

test('the sheet explains, backs up, verifies and migrates old counts and old visits', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-one', url: 'https://offline.example/old-one', name: 'Old one', clickCount: 3, uses: { devA: 5, devB: 2 } }
  ]);
  const base = 1_700_000_000_000;
  await seedOldVisitDb(page, [
    { row: { seq: 1, url: 'https://offline.example/old-one', host: 'offline.example', visitedMs: base, private: false, source: 'capture' } },
    { local: true, row: { id: 'local-1', url: 'https://offline.example/old-one', visitedMs: base + 1000 }, key: 'local-1' }
  ]);

  const dialog = await unlockToWizard(page, phrase);
  /* Explain step names what moves and what stays. */
  await expect(dialog).toContainText(/1 bookmarks carry saved counts \(10 uses\)/i);
  await expect(dialog).toContainText(/2 rows from the old visit database/i);
  await expect(dialog).toContainText(/No account is created or changed/i);

  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Back up before migrating' })).toBeVisible();
  const saved = dialog.getByRole('checkbox', { name: /I have saved this backup file/i });
  const toVerify = dialog.getByRole('button', { name: 'Continue to verify' });
  await expect(saved).toBeDisabled();
  await expect(toVerify).toBeDisabled();

  const downloading = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download sealed backup' }).click();
  const download = await downloading;
  const backupText = await downloadText(download);
  const envelope = JSON.parse(backupText);
  expect(envelope.format).toBe('bookmarks-sealed/2');
  expect(backupText).not.toContain('offline.example/old-one');
  await expect(saved).toBeEnabled();
  await saved.check();
  await expect(toVerify).toBeEnabled();
  await toVerify.click();

  /* Verify step: a wrong file is refused and Migrate stays disabled; the saved file passes. */
  const migrate = dialog.getByRole('button', { name: 'Migrate now' });
  await expect(migrate).toBeDisabled();
  const wrongChooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await wrongChooser).setFiles({
    name: 'wrong.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'bookmarks-plain/1', document: {} }), 'utf8')
  });
  await expect(dialog.getByRole('status')).toContainText(/not a profile backup/i);
  await expect(migrate).toBeDisabled();

  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await chooser).setFiles({
    name: download.suggestedFilename(),
    mimeType: 'application/json',
    buffer: Buffer.from(backupText, 'utf8')
  });
  await expect(dialog.getByRole('status')).toContainText(/Backup matches this vault/i);
  await expect(migrate).toBeEnabled();
  await migrate.click();

  await expect(dialog.getByRole('heading', { name: 'Migration complete' })).toBeVisible({ timeout: 30_000 });
  await expect(dialog).toContainText(/Moved 10 earlier counts across 1 bookmarks/i);
  await expect(dialog).toContainText(/Folded 2 rows from the old visit database/i);
  await expect(dialog).toContainText(/not changed/i);
  await openListAfterMigration(page, dialog);

  /* 10 old uses plus 2 old visits: 12. The old block says 10 across one address, and the old database is gone. */
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(12);
  await expect(page.locator('#collected-legacy')).toContainText(/10 visits across 1 address/i);
  expect(await oldVisitDbExists(page)).toBe(false);

  /* The migrated document was saved: the next unlock opens straight to the vault with no sheet. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#modal-root .modal')).toBeHidden();
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits).toBe(12);
});

test('staying locked changes nothing, and a plain backup migrates on the next try', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-plain', url: 'https://offline.example/old-plain', name: 'Old plain', clickCount: 4 }
  ]);
  await seedOldVisitDb(page, [
    { row: { seq: 1, url: 'https://offline.example/old-plain', host: 'offline.example', visitedMs: 1_700_000_000_000, private: false, source: 'capture' } }
  ]);

  const dialog = await unlockToWizard(page, phrase);
  await dialog.getByRole('button', { name: 'Stay locked' }).click();
  await expect(page.locator('#lock-view')).toBeVisible();
  await expect(page.locator('#app-view')).toBeHidden();
  await expect(page.locator('#modal-root .modal')).toHaveCount(0);
  /* Nothing was written: the old database is still there. */
  expect(await oldVisitDbExists(page)).toBe(true);

  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(dialog.getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible({ timeout: 30_000 });
  const done = await completeMigration(page, { kind: 'plain' });
  const envelope = JSON.parse(done.text);
  expect(envelope.format).toBe('bookmarks-plain/2');
  expect(envelope.history).toBeTruthy();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(5);
  await expect(page.locator('#collected-legacy')).toContainText(/4 visits across 1 address/i);
  expect(await oldVisitDbExists(page)).toBe(false);
});

test('a changed backup file is refused at verification, and the untampered file passes', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-verify', url: 'https://offline.example/old-verify', name: 'Old verify', openCount: 6 }
  ]);
  await seedOldVisitDb(page, [
    { row: { seq: 1, url: 'https://offline.example/old-verify', host: 'offline.example', visitedMs: 1_700_000_000_000, private: false, source: 'capture' } }
  ]);
  const dialog = await unlockToWizard(page, phrase);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();

  const downloading = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download plain text backup' }).click();
  const download = await downloading;
  const original = await downloadText(download);
  await dialog.getByRole('checkbox', { name: /I have saved this backup file/i }).check();
  await dialog.getByRole('button', { name: 'Continue to verify' }).click();

  const tampered = JSON.parse(original);
  tampered.history.visits[0].visitedMs += 1000;
  const tamperedText = JSON.stringify(tampered);
  const migrate = dialog.getByRole('button', { name: 'Migrate now' });

  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await chooser).setFiles({
    name: 'tampered.json',
    mimeType: 'application/json',
    buffer: Buffer.from(tamperedText, 'utf8')
  });
  await expect(dialog.getByRole('status')).toContainText(/does not match this device/i);
  await expect(migrate).toBeDisabled();

  const chooser2 = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await chooser2).setFiles({
    name: download.suggestedFilename(),
    mimeType: 'application/json',
    buffer: Buffer.from(original, 'utf8')
  });
  await expect(dialog.getByRole('status')).toContainText(/Backup matches this vault/i);
  await expect(migrate).toBeEnabled();
  await migrate.click();
  await openListAfterMigration(page, dialog);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(7);
});

async function breakLegacyStoreOnce(page) {
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    let fired = false;
    IDBObjectStore.prototype.put = function put(...args) {
      if (!fired && this.transaction && this.transaction.mode === 'readwrite' && this.name === 'legacy') {
        fired = true;
        throw new Error('simulated disk refusal');
      }
      return original.apply(this, args);
    };
  });
}

async function unlockAndVerify(page, phrase) {
  const dialog = await unlockToWizard(page, phrase);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  const downloading = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download sealed backup' }).click();
  const download = await downloading;
  const text = await downloadText(download);
  await dialog.getByRole('checkbox', { name: /I have saved this backup file/i }).check();
  await dialog.getByRole('button', { name: 'Continue to verify' }).click();
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await chooser).setFiles({
    name: download.suggestedFilename(),
    mimeType: 'application/json',
    buffer: Buffer.from(text, 'utf8')
  });
  await expect(dialog.getByRole('button', { name: 'Migrate now' })).toBeEnabled();
  return dialog;
}

test('a failed migration keeps the vault and succeeds on Try again', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-retry', url: 'https://offline.example/old-retry', name: 'Old retry', clickCount: 8 }
  ]);
  const dialog = await unlockAndVerify(page, phrase);
  await breakLegacyStoreOnce(page);
  await dialog.getByRole('button', { name: 'Migrate now' }).click();

  await expect(dialog.getByRole('heading', { name: 'Migration failed' })).toBeVisible({ timeout: 30_000 });
  await expect(dialog).toContainText(/could not be written/i);
  await expect(dialog).toContainText(/Nothing in your vault was replaced/i);
  await expect(page.locator('#app-view')).toBeHidden();

  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(dialog.getByRole('button', { name: 'Open vault' })).toBeVisible({ timeout: 30_000 });
  await openListAfterMigration(page, dialog);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(8);
});

test('a failed migration can start fresh from the verified backup', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-fresh', url: 'https://offline.example/old-fresh', name: 'Old fresh', clickCount: 9 }
  ]);
  const dialog = await unlockAndVerify(page, phrase);
  await breakLegacyStoreOnce(page);
  await dialog.getByRole('button', { name: 'Migrate now' }).click();

  await expect(dialog.getByRole('heading', { name: 'Migration failed' })).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Start fresh from backup' }).click();
  await expect(dialog.getByRole('button', { name: 'Open vault' })).toBeVisible({ timeout: 30_000 });
  await openListAfterMigration(page, dialog);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(9);
  await expect(page.locator('#collected-legacy')).toContainText(/9 visits across 1 address/i);
});

test('a remembered device migrates once and then opens without the sheet', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-remember', url: 'https://offline.example/old-remember', name: 'Old remember', clickCount: 5 }
  ]);

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#remember').check();
  await page.locator('#unlock-button').click();
  const dialog = page.locator('#modal-root .modal');
  await expect(dialog.getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible({ timeout: 30_000 });
  await completeMigration(page, { kind: 'sealed' });
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(5);

  /* The remembered record opens the migrated vault directly, with no phrase and no sheet. */
  await page.reload();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#modal-root .modal')).toBeHidden();
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits).toBe(5);
});

test('a backup taken before a new visit is refused until a fresh one is verified', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-stale', url: 'https://offline.example/old-stale', name: 'Old stale', clickCount: 3 }
  ]);
  const dialog = await unlockToWizard(page, phrase);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();

  const firstDownload = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download plain text backup' }).click();
  const first = await downloadText(await firstDownload);
  const saved = dialog.getByRole('checkbox', { name: /I have saved this backup file/i });
  await saved.check();
  await dialog.getByRole('button', { name: 'Continue to verify' }).click();

  /* A visit arrives on this device after the backup was written. */
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('bookmarks-visit-log');
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('visits', 'readwrite');
          tx.objectStore('visits').put(
            { profileId: 'newprofile', url: 'https://offline.example/old-stale', times: [Date.now()] },
            'newprofile|https://offline.example/old-stale'
          );
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      })
  );

  const migrate = dialog.getByRole('button', { name: 'Migrate now' });
  const staleChooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await staleChooser).setFiles({
    name: 'stale.json',
    mimeType: 'application/json',
    buffer: Buffer.from(first, 'utf8')
  });
  await expect(dialog.getByRole('status')).toContainText(/new since the file was written/i);
  await expect(migrate).toBeDisabled();

  /* Back, download a fresh backup that includes the visit, and verify that one. */
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  const freshDownload = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download plain text backup' }).click();
  const fresh = await downloadText(await freshDownload);
  await expect(saved).toBeChecked();
  await expect(dialog.getByRole('button', { name: 'Continue to verify' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Continue to verify' }).click();
  const freshChooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose backup file' }).click();
  await (await freshChooser).setFiles({
    name: 'fresh.json',
    mimeType: 'application/json',
    buffer: Buffer.from(fresh, 'utf8')
  });
  await expect(dialog.getByRole('status')).toContainText(/Backup matches this vault/i);
  await expect(migrate).toBeEnabled();
  await migrate.click();
  await openListAfterMigration(page, dialog);

  /* 3 old uses plus the new visit: 4. */
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(4);
  await expect(page.locator('#collected-legacy')).toContainText(/3 visits across 1 address/i);
});

test('an older sealed backup restores its counts as earlier visits and says so', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${OFFLINE_URL}/`);
  const { phrase, envelope } = await page.evaluate(async () => {
    const cryptoModule = await import('/crypto.js');
    const strong = cryptoModule.generateStrongPhrase();
    const derived = await cryptoModule.deriveAccount(strong, { kdf: 'argon2id' });
    const document = {
      schema: 1,
      bookmarks: [
        {
          id: 'old-backup',
          url: 'https://offline.example/old-backup',
          hostname: 'offline.example',
          origin: 'https://offline.example',
          name: 'Old backup',
          category: '',
          search: '',
          pinned: false,
          hideLabel: false,
          icon: null,
          color: null,
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2025-02-01T00:00:00.000Z',
          clickCount: 2,
          uses: { oldDevice: 4 },
          lastClickedAt: '2025-02-01T00:00:00.000Z'
        }
      ],
      tombstones: [],
      prefs: { iconOnly: false }
    };
    const sealed = await cryptoModule.sealVault(derived.vaultKey, document, derived.accountId, 1);
    return {
      phrase: strong,
      envelope: JSON.stringify({
        format: 'bookmarks-sealed/1',
        exported_at: '2025-02-01T00:00:00.000Z',
        vault: { iv: sealed.iv, ct: sealed.ct, at: sealed.at, kdf: 'argon2id' }
      })
    };
  });

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#welcome-restore').click();
  await (await chooser).setFiles({
    name: 'older-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(envelope, 'utf8')
  });
  await page.locator('#phrase').fill(phrase);
  await page.locator('#restore-pending-go').click({ force: true });
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#status')).toContainText(/saved counts were kept as earlier visits/i, { timeout: 8_000 });
  await dismissFirstRun(page);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(6);
  await expect(page.locator('#collected-legacy')).toContainText(/6 visits across 1 address/i);

  /* The cleaned document was saved: a later unlock opens directly with the same 6. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits).toBe(6);
});

test('an old visit database with only malformed rows neither prompts nor breaks unlock', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/clean', name: 'Clean' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('bookmarks-visits', 2);
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const name of ['visits', 'local', 'meta']) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction(['visits', 'local'], 'readwrite');
          tx.objectStore('visits').put({ seq: 1, url: 42, visitedMs: 1_700_000_000_000 }, 1);
          tx.objectStore('visits').put({ seq: 2, url: 'https://offline.example/bad', visitedMs: 'not-a-time' }, 2);
          tx.objectStore('visits').put({ seq: 3, visitedMs: 1_700_000_000_000 }, 3);
          tx.objectStore('local').put({ id: 'x', url: 'javascript:alert(1)', visitedMs: 1_700_000_000_000 }, 'x');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      })
  );

  /* No valid old rows: the unlock opens straight to the vault, and the one real visit is untouched. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await expect(page.locator('#modal-root .modal')).toHaveCount(0);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(1);
});

test('a blocked old-database delete is retried on the next unlock without doubling visits', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-blocked', url: 'https://offline.example/old-blocked', name: 'Old blocked', clickCount: 2 }
  ]);
  await seedOldVisitDb(page, [
    {
      row: {
        seq: 1,
        url: 'https://offline.example/old-blocked',
        host: 'offline.example',
        visitedMs: 1_700_000_000_000,
        private: false,
        source: 'capture'
      }
    }
  ]);

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  /* Make the delete request answer blocked for this first migration, the way another tab holding the old database
     would; the rows stay where they are and the next unlock sees them again. */
  await page.evaluate(() => {
    window.__realDeleteDatabase = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = (name) => {
      if (name === 'bookmarks-visits') {
        const fake = {};
        setTimeout(() => fake.onblocked?.(), 0);
        return fake;
      }
      return window.__realDeleteDatabase(name);
    };
  });

  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  const dialog = page.locator('#modal-root .modal');
  await expect(dialog.getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible({ timeout: 30_000 });
  await completeMigration(page, { kind: 'sealed' });
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(3);
  expect(await oldVisitDbExists(page)).toBe(true);

  /* Reloading restores the real delete; the next unlock folds the same rows again without doubling, and the
     database goes. */
  const again = await unlockToWizard(page, phrase);
  await expect(again.getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible();
  await completeMigration(page, { kind: 'plain' });
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(3);
  expect(await oldVisitDbExists(page)).toBe(false);
});

test('two tabs migrating the same old vault converge without doubling', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.goto(`${OFFLINE_URL}/`);
  const phrase = await seedOldVault(page, [
    { id: 'old-tabs', url: 'https://offline.example/old-tabs', name: 'Old tabs', clickCount: 5 }
  ]);
  const second = await context.newPage();
  second.setDefaultTimeout(15_000);
  await second.goto(`${OFFLINE_URL}/`);
  await expect(second.locator('#lock-view')).toBeVisible();

  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await second.reload();
  await expect(second.locator('#lock-view')).toBeVisible();

  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#modal-root .modal').getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible({
    timeout: 30_000
  });
  await second.locator('#phrase').fill(phrase);
  await second.locator('#unlock-button').click();
  await expect(second.locator('#modal-root .modal').getByRole('heading', { name: 'Migrate this vault?' })).toBeVisible({
    timeout: 30_000
  });

  await completeMigration(page, { kind: 'sealed' });
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(page);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(5);

  /* The second tab finishes its own sheet after the first tab has saved a newer version. */
  await completeMigration(second, { kind: 'plain' });
  await expect(second.locator('#app-view')).toBeVisible({ timeout: 60_000 });
  await dismissFirstRun(second);
  await showList(second);
  await expect.poll(async () => (await rows(second))[0]?.visits, { timeout: 15_000 }).toBe(5);

  /* The saved document is clean: a reload opens directly with the same total. */
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await unlockVault(page, phrase);
  await showList(page);
  await expect.poll(async () => (await rows(page))[0]?.visits, { timeout: 15_000 }).toBe(5);
  await second.close();
});
