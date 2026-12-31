/**
 * Offline hardening: security, accessibility, responsive layout and performance on the static vault page.
 *
 * The page is served from plain files on the loopback origin: there is no Worker, no API and no extension. Each test
 * gets a fresh browser context. No production URL is contacted, and every external request is recorded so a leak
 * fails the test.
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
  showPills,
  test
} from './offline-helpers.mjs';

/** Create a vault and track external network requests and page errors. */
async function fresh(page, { viewport } = {}) {
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(OFFLINE_URL) && !/^(data|blob|about):/.test(url)) external.push(url);
  });
  if (viewport) await page.setViewportSize(viewport);
  const phrase = await createVault(page);
  await showList(page);
  return { phrase, errors, external };
}

/** A plain export envelope with `count` bookmarks for fast bulk import. */
function bulkExport(count) {
  const bookmarks = Array.from({ length: count }, (_, index) => ({
    id: `bulk-${index}`,
    url: `https://offline.example/page/${index}`,
    hostname: 'offline.example',
    origin: 'https://offline.example',
    name: `Bulk bookmark ${String(index).padStart(3, '0')}`,
    search: '',
    category: index % 2 === 0 ? 'Even' : 'Odd',
    pinned: false,
    hideLabel: false,
    icon: null,
    color: null,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
  }));
  return JSON.stringify({
    format: 'bookmarks-plain/1',
    exported_at: '2026-01-01T00:00:00.000Z',
    document: { schema: 1, bookmarks, tombstones: [], prefs: { iconOnly: false } }
  });
}

async function importFile(page, { name = 'bulk.json', mimeType = 'application/json', text }) {
  const body = await openSettings(page);
  await body.locator('.settings-nav-item').first().click();
  const pane = body.locator('.settings-pane');
  const details = pane.locator('details.settings-more').first();
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  const chooserPromise = page.waitForEvent('filechooser');
  await pane.locator('.settings-item').filter({ hasText: /a json or html file/i }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name, mimeType, buffer: Buffer.from(text, 'utf8') });
  const dialog = page.locator('#modal-root .modal').filter({ hasText: /Import bookmarks/i });
  const offered = await dialog.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  if (offered) await dialog.getByRole('button', { name: 'Merge' }).click();
}

/* ------------------------------------------------------------------ security */

test('markup in a name, category or address is rendered as text, never as nodes', async ({ page }) => {
  const { errors } = await fresh(page);
  const payload = JSON.stringify([
    {
      url: 'https://offline.example/<img src=x onerror=alert(1)>',
      name: '<img src=x onerror="window.__xss=1">Name',
      category: '<script>window.__xss=2</script>'
    }
  ]);
  let alerted = false;
  page.on('dialog', (dialog) => { alerted = true; dialog.dismiss(); });
  await importFile(page, { text: payload });
  await expect(page.locator('#status')).toContainText(/imported/i, { timeout: 15_000 });

  await expect.poll(async () => (await rows(page)).length).toBe(1);
  const first = (await rows(page))[0];
  expect(first.name).toContain('<img src=x onerror=alert(1)>');
  /* The dangerous name still labels the row's own actions, as text. */
  await expect(page.locator('#list .row[data-kind="page"] .row-link')).toHaveAttribute('href', /offline\.example/);
  await expect(page.locator('#list img')).toHaveCount(0);
  await expect(page.locator('#list script')).toHaveCount(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(alerted).toBe(false);
  expect(errors).toEqual([]);
});

test('unsafe schemes are refused by the add form and never become a link', async ({ page }) => {
  await fresh(page);
  for (const url of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:msgbox(1)']) {
    await addBookmark(page, { url, name: 'Bad' });
    await expect(page.locator('#status')).toContainText(/not a page address/i);
    await expect(page.locator('#add-url')).toHaveAttribute('aria-invalid', 'true');
  }
  await expect(page.locator('#list .row:not(.row-head)')).toHaveCount(0);
});

test('every row link is http(s), opens a new tab, and nothing is fetched while rendering', async ({ page }) => {
  const { errors, external } = await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/one', name: 'One' });
  await addBookmark(page, { url: 'https://offline.example/two', name: 'Two' });
  await expect.poll(async () => (await rows(page)).length).toBe(2);
  await page.waitForTimeout(800);

  const links = await page.locator('#list .row-link').evaluateAll((nodes) =>
    nodes.map((node) => ({
      href: node.getAttribute('href'),
      target: node.getAttribute('target'),
      rel: node.getAttribute('rel')
    }))
  );
  for (const link of links) {
    expect(link.href).toMatch(/^https:\/\//);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
  }
  /* Nothing the page asked for while rendering names a bookmark's host or another origin. */
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test('a locked vault clears the DOM and leaves no plaintext bookmark in device storage', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/hidden-path', name: 'Hidden Bookmark' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  /* While unlocked the hostname only appears where the list is drawn; nothing in localStorage names it. */
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('offline.example/hidden-path');

  await lockVault(page);
  expect(await page.content()).not.toContain('Hidden Bookmark');
  expect(await page.content()).not.toContain('offline.example/hidden-path');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('Hidden Bookmark');
});

test('the page and every script it loads come from its own origin', async ({ page }) => {
  const external = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(OFFLINE_URL) && !/^(data|blob|about):/.test(url)) external.push(url);
  });
  await createVault(page);
  await addBookmark(page, { url: 'https://offline.example/own-origin', name: 'Own origin' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await page.waitForTimeout(1000);
  expect(external).toEqual([]);
  const scripts = await page.locator('script[src]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('src')));
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) expect(src.startsWith('/')).toBe(true);
});

/* ------------------------------------------------------------------ accessibility */

test('the skip link is first in the tab order, hidden until focused, and moves focus into the main content', async ({ page }) => {
  await page.goto(`${OFFLINE_URL}/`);
  await expect(page.locator('#lock-view')).toBeVisible();
  const first = await page.evaluate(() => {
    const focusable = document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])');
    return focusable[0]?.textContent?.trim();
  });
  expect(first).toBe('Skip to content');

  const skip = page.getByRole('link', { name: 'Skip to content' });
  expect(await skip.evaluate((node) => node.getBoundingClientRect().x)).toBeLessThan(0);
  await skip.focus();
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => Boolean(document.activeElement.closest('#main')))).toBe(true);
});

test('the welcome screen and the lock form give every control a name and describe the phrase field', async ({ page }) => {
  await page.goto(`${OFFLINE_URL}/`);
  await expect(page.locator('#lock-view')).toBeVisible();
  await expect(page.locator('#welcome-create')).toHaveAccessibleName(/create a vault/i);
  await expect(page.locator('#welcome-open')).toHaveAccessibleName(/have a phrase/i);
  await expect(page.locator('#welcome-restore')).toHaveAccessibleName(/restore a sealed backup/i);

  const phrase = await createVault(page);
  await page.locator('#settings-button').click();
  await page.locator('.settings-nav-item').filter({ hasText: /^This device$/i }).click();
  await page.locator('.settings-pane .settings-item').filter({ hasText: /lock the vault/i }).click();
  await page.locator('#modal-root').getByRole('button', { name: /^Lock$/ }).click();
  await expect(page.locator('#lock-view')).toBeVisible();

  await expect(page.locator('#phrase')).toHaveAttribute('aria-describedby', /phrase-hint/);
  await expect(page.locator('#phrase')).toHaveAccessibleName(/^your phrase$/i);
  await expect(page.locator('#unlock-button')).toHaveAccessibleName(/unlock/i);
  await expect(page.locator('#restore-button')).toHaveAccessibleName(/restore a sealed backup/i);
  await expect(page.locator('#remember')).toHaveAccessibleName(/stay unlocked/i);
  void phrase;
});

test('opening the add form moves focus into it, reports expanded state, and Cancel returns focus', async ({ page }) => {
  await fresh(page);
  await expect(page.locator('#add-toggle')).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#add-toggle').click();
  await expect(page.locator('#add-form')).toBeVisible();
  await expect(page.locator('#add-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#add-url')).toBeFocused();
  await page.locator('#add-cancel').click();
  await expect(page.locator('#add-form')).toBeHidden();
  await expect(page.locator('#add-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#add-toggle')).toBeFocused();
});

test('vault controls and row actions have names in both views, and the list view is a table', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/named', name: 'Named' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  for (const label of ['Settings', 'Insights', 'Lock the vault', 'Add a bookmark']) {
    await expect(page.getByRole('button', { name: label, exact: true })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: 'Pin Named' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit Named' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete Named' })).toBeVisible();

  /* The list view exposes its header as a table row with column names. */
  await showList(page);
  await expect(page.locator('#list')).toHaveAttribute('role', 'table');
  const headers = await page.locator('#list .row-head span').evaluateAll((nodes) =>
    nodes.map((node) => node.textContent.trim()).filter(Boolean)
  );
  expect(headers).toEqual(['Name', 'Address', 'Visits', 'Last used']);

  /* Pills view keeps the row reachable by keyboard and hides the editing actions. */
  await showPills(page);
  await expect(page.locator('#list .row-actions').first()).toBeHidden();
  await expect(page.locator('#list .row-link').first()).toBeVisible();
});

test('every focus stop in the vault paints a visible focus ring', async ({ page }) => {
  await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/focus', name: 'Focus' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => {
      const node = document.activeElement;
      if (!node || node === document.body) return { tag: 'none' };
      const style = getComputedStyle(node);
      return {
        tag: node.tagName,
        outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0,
        shadow: style.boxShadow && style.boxShadow !== 'none'
      };
    });
    if (ring.tag === 'none') continue;
    expect(Boolean(ring.outline || ring.shadow), `${ring.tag} paints a focus ring`).toBe(true);
  }
});

test('settings: nav marks the current pane, Back returns, and Escape closes the page', async ({ page }) => {
  await fresh(page);
  const body = await openSettings(page);
  const nav = body.locator('.settings-nav-item');
  await expect(nav.first()).toHaveAttribute('aria-current', 'page');
  await nav.filter({ hasText: /^Sync$/i }).click();
  await expect(new URL(page.url()).hash).toBe('#/settings/sync');
  await expect(nav.filter({ hasText: /^Sync$/i })).toHaveAttribute('aria-current', 'page');
  await expect(body.locator('.settings-pane-title')).toHaveText('Sync');

  await page.locator('#settings-back').click();
  await expect(page.locator('#settings-view')).toBeHidden();
  await expect(page.locator('#app-view')).toBeVisible();

  await openSettings(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-view')).toBeHidden();
});

test('with reduced motion requested, dialogs and the add form still open and close at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await fresh(page);
  await page.locator('#add-toggle').click();
  await expect(page.locator('#add-form')).toBeVisible();
  const duration = await page
    .locator('#add-form')
    .evaluate((node) => getComputedStyle(node).transitionDuration + ' ' + getComputedStyle(node).animationDuration);
  expect(duration).not.toMatch(/\b(0\.[2-9]\d*s|[1-9]\d*s)/);

  await addBookmark(page, { url: 'https://offline.example/reduced', name: 'Reduced' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  await page.locator('#settings-button').click();
  await expect(page.locator('#settings-view')).toBeVisible();
  await page.locator('#settings-back').click();
  await expect(page.locator('#settings-view')).toBeHidden();
});

test('a long name and address do not overflow at phone, tablet or desktop widths', async ({ page }) => {
  const { errors } = await fresh(page);
  await addBookmark(page, {
    url: `https://offline.example/${'very-long-path-segment/'.repeat(6)}end?with=query&and=more`,
    name: 'A very long bookmark name that must wrap or clip cleanly without pushing the page sideways'
  });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  for (const [width, height] of [[360, 740], [768, 900], [1280, 900]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      inner: window.innerWidth
    }));
    expect(overflow.scroll, `no sideways scroll at ${width}`).toBeLessThanOrEqual(overflow.inner + 1);
    await expect(page.locator('#add-toggle')).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('a status message is announced in a polite live region and the toast leaves the tab order', async ({ page }) => {
  await fresh(page);
  await expect(page.locator('#status')).toHaveAttribute('role', 'status');
  await expect(page.locator('#status')).toHaveAttribute('aria-live', 'polite');
  await addBookmark(page, { url: 'https://offline.example/announce', name: 'Announce' });
  await expect(page.locator('#status')).toContainText(/added announce/i);

  await page.getByRole('button', { name: 'Delete Announce' }).click();
  await expect(page.locator('#status')).toContainText(/deleted announce/i);
  await page.waitForTimeout(6500);
  const left = await page.locator('#status').evaluate((node) => ({
    hidden: node.hidden,
    buttons: node.querySelectorAll('button').length
  }));
  expect(left.hidden || left.buttons === 0).toBe(true);
});

/* ------------------------------------------------------------------ performance and load */

test('200 bookmarks import, render, search and re-sort inside generous budgets', async ({ page }) => {
  test.setTimeout(150_000);
  const { errors } = await fresh(page);

  const importStart = Date.now();
  await importFile(page, { text: bulkExport(200) });
  await expect(page.locator('#status')).toContainText(/imported 200 bookmarks/i, { timeout: 30_000 });
  /* One site with 200 pages: the tree draws the top 6 and an overflow pill for the other 194. */
  await expect.poll(async () => (await rows(page)).length, { timeout: 30_000 }).toBe(6);
  await expect(page.locator('#list .row[data-kind="more"]')).toContainText('+194 more');
  const importMs = Date.now() - importStart;
  expect(importMs).toBeLessThan(20_000);

  const searchStart = Date.now();
  await page.locator('#search').fill('page/123');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1, { timeout: 5000 });
  const searchMs = Date.now() - searchStart;
  expect(searchMs).toBeLessThan(3_000);
  await page.locator('#search').fill('');
  await expect.poll(async () => (await rows(page)).length).toBe(6);

  const sortStart = Date.now();
  await page.locator('#sort').selectOption('name');
  await expect.poll(async () => (await rows(page))[0].name).toBe('/page/0');
  const sortMs = Date.now() - sortStart;
  expect(sortMs).toBeLessThan(3_000);
  expect(errors).toEqual([]);
});

test('reload and unlock with 200 bookmarks finishes inside a budget', async ({ page }) => {
  test.setTimeout(150_000);
  const { phrase, errors } = await fresh(page);
  await importFile(page, { text: bulkExport(200) });
  await expect(page.locator('#status')).toContainText(/imported 200 bookmarks/i, { timeout: 30_000 });
  await expect.poll(async () => (await rows(page)).length, { timeout: 30_000 }).toBe(6);

  const start = Date.now();
  await page.reload();
  await expect(page.locator('#lock-view')).toBeVisible();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#vault-status')).toContainText(/200 bookmarks/i, { timeout: 30_000 });
  await expect.poll(async () => (await rows(page)).length, { timeout: 30_000 }).toBe(6);
  expect(Date.now() - start).toBeLessThan(15_000);
  expect(errors).toEqual([]);
});

test('a 20,000-visit log unlocks and interacts without errors', async ({ page }) => {
  test.setTimeout(150_000);
  const { phrase, errors } = await fresh(page);
  await addBookmark(page, { url: 'https://offline.example/heavy', name: 'Heavy' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  const base = 1_700_000_000_000;
  const records = Array.from({ length: 50 }, (_, index) => ({
    key: `p1|https://offline.example/page/${index}`,
    profileId: 'p1',
    url: `https://offline.example/page/${index}`,
    times: Array.from({ length: 400 }, (__, at) => base + at * 60_000 + index)
  }));
  await seedVisits(page, records);

  const start = Date.now();
  await page.reload();
  await page.locator('#phrase').fill(phrase);
  await page.locator('#unlock-button').click();
  await expect(page.locator('#app-view')).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  expect(Date.now() - start).toBeLessThan(15_000);

  await page.locator('#search').fill('heavy');
  await expect(page.locator('#list .row[data-kind="page"]')).toHaveCount(1);
  await page.locator('#search').fill('');
  await page.locator('#sort').selectOption('name');
  await page.waitForTimeout(300);
  expect(errors).toEqual([]);
});

test('text and background contrast stays readable on the lock screen and in the vault list', async ({ page }) => {
  test.setTimeout(90_000);
  const lowContrast = async () =>
    page.evaluate(() => {
      const parse = (colour) => {
        const match = colour.match(/rgba?\((\d+),?\s*(\d+),?\s*(\d+)(?:,?\s*([\d.]+))?\)/);
        return match ? { r: +match[1], g: +match[2], b: +match[3], a: match[4] === undefined ? 1 : +match[4] } : null;
      };
      const luminance = ({ r, g, b }) => {
        const channel = (value) => {
          const v = value / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
      };
      const backgroundOf = (node) => {
        let at = node;
        while (at && at !== document.documentElement) {
          const colour = parse(getComputedStyle(at).backgroundColor);
          if (colour && colour.a > 0.9) return colour;
          at = at.parentElement;
        }
        return parse(getComputedStyle(document.body).backgroundColor) ?? { r: 0, g: 0, b: 0, a: 1 };
      };
      const failures = [];
      for (const element of document.querySelectorAll('main *')) {
        if (!element.childNodes.length) continue;
        const text = [...element.childNodes]
          .filter((node) => node.nodeType === 3 && node.textContent.trim())
          .map((node) => node.textContent.trim())
          .join(' ');
        if (!text) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = getComputedStyle(element);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
        const foreground = parse(style.color);
        if (!foreground) continue;
        const background = backgroundOf(element);
        const a = luminance(foreground);
        const b = luminance(background);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const size = Number.parseFloat(style.fontSize);
        const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
        if (ratio < (large ? 3 : 4.5)) failures.push({ text: text.slice(0, 40), ratio: Number(ratio.toFixed(2)) });
      }
      return failures;
    });

  await page.goto(`${OFFLINE_URL}/`);
  await expect(page.locator('#lock-view')).toBeVisible();
  expect(await lowContrast()).toEqual([]);

  await createVault(page);
  await showList(page);
  await addBookmark(page, { url: 'https://offline.example/contrast', name: 'Contrast row', category: 'Reading' });
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  expect(await lowContrast()).toEqual([]);
});

test('a cold load renders the shell inside a budget and asks its own origin only', async ({ page }) => {
  test.setTimeout(60_000);
  const urls = [];
  page.on('request', (request) => urls.push(request.url()));
  const started = Date.now();
  await page.goto(`${OFFLINE_URL}/`, { waitUntil: 'load' });
  await expect(page.locator('#lock-view')).toBeVisible();
  const elapsed = Date.now() - started;

  const timing = await page.evaluate(() => {
    const entry = performance.getEntriesByType('navigation')[0];
    return entry
      ? { dom: entry.domContentLoadedEventEnd, load: entry.loadEventEnd, requests: performance.getEntriesByType('resource').length }
      : null;
  });
  expect(timing).not.toBeNull();
  expect(timing.dom).toBeLessThan(3_000);
  expect(timing.load).toBeLessThan(5_000);
  expect(elapsed).toBeLessThan(8_000);
  /* The shell loads about 40 files: the app modules, the crypto vendor code and now i18n.js. */
  expect(timing.requests).toBeLessThan(45);
  expect(urls.every((url) => url.startsWith(OFFLINE_URL))).toBe(true);
});
