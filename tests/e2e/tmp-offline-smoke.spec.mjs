import { createVault, addBookmark, rows, test, expect, OFFLINE_URL } from './offline-helpers.mjs';

test('offline smoke', async ({ page }) => {
  test.setTimeout(90_000);
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  const phrase = await createVault(page);
  expect(phrase.split(' ')).toHaveLength(20);
  await addBookmark(page, { url: 'https://offline.example/a', name: 'Alpha' });
  await expect.poll(async () => (await rows(page)).map((r) => r.name)).toEqual(['Alpha']);
  console.log('rows', JSON.stringify(await rows(page)));
});
