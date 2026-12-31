/**
 * The edit sheet offers the new site's name when the address moves.
 *
 * An edited address changes the site behind the row, and a name written for the old site does not
 * describe the new one. The page already asks a host for its <title> when a bookmark is added;
 * the edit sheet does the same from the address field, but only as an offer: a name already there
 * is never overwritten without the person choosing Use, and an empty name is filled the way the
 * add form fills it. These cases read the shipped source because the behaviour lives in the DOM
 * handlers of the sheet, not in a module the unit tests can call.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = join(dirname(dirname(fileURLToPath(import.meta.url))), 'public');
const source = readFileSync(join(publicDir, 'app.js'), 'utf8');

/** The body of `openEditModal`, so an assertion cannot match some other sheet. */
function editSheet() {
  const start = source.indexOf('function openEditModal(');
  assert.notEqual(start, -1, 'openEditModal is missing from app.js');
  const next = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

test('the edit sheet asks the new host for its title when the address changes', () => {
  const sheet = editSheet();

  assert.match(sheet, /fetchPageTitle\(hostname\)/, 'the edit sheet never asks the new host for a title');
  assert.match(
    sheet,
    /url\.addEventListener\('input',[\s\S]*?setTimeout\(lookupEditedTitle,\s*TITLE_SUGGEST_DELAY_MS\)/,
    'the address field is not watched, so an edited address is never checked'
  );
  assert.match(
    source,
    /const TITLE_SUGGEST_DELAY_MS\s*=\s*\d+;/,
    'the look-up has no delay, so every keystroke would ask the server'
  );
});

test('a name already on the bookmark is offered, not replaced', () => {
  const sheet = editSheet();

  assert.match(sheet, /text:\s*t\('Use'\)/, 'there is no Use choice for the offered title');
  assert.match(sheet, /text:\s*t\('Keep'\)/, 'there is no Keep choice for the current name');
  /* The only write of the fetched label into the name field is the empty case. */
  const writes = [...sheet.matchAll(/name\.value\s*=\s*(label|offeredTitle)/g)].map((match) => match[1]);
  assert.deepEqual(writes, ['label', 'offeredTitle'], 'the fetched title is written somewhere other than Use');
  assert.match(
    sheet,
    /if \(name\.value\.trim\(\) === ''\)\s*\{\s*name\.value = label;/,
    'an empty name is not filled from the new site, or a filled name is overwritten'
  );
  assert.match(sheet, /useTitle\.addEventListener\('click'/, 'Use does nothing');
  assert.match(sheet, /keepTitle\.addEventListener\('click'/, 'Keep does nothing');
});

test('a late answer or a kept name is not offered again', () => {
  const sheet = editSheet();

  assert.match(
    sheet,
    /if \(seq !== titleSeq \|\| sheetClosed\) return;/,
    'an answer for an older address or a closed sheet can still be shown'
  );
  assert.match(
    sheet,
    /if \(current\.url !== next\.url\) return;/,
    'an answer can be shown after the address field moved on'
  );
  assert.match(
    sheet,
    /dismissedAt\s*=\s*normalizeUrl\(url\.value\)\.url/,
    'Keep is forgotten, so the same offer returns for the same address'
  );
  assert.match(
    sheet,
    /next\.url === dismissedAt/,
    'a dismissed offer is not suppressed'
  );
});

test('Save and Enter wait for the new site’s title before writing', () => {
  const sheet = editSheet();

  assert.match(
    sheet,
    /saveButton\.addEventListener\('click', async \(\) => \{/,
    'the save handler is synchronous, so Enter and Save slip past the look-up'
  );
  assert.match(
    sheet,
    /const pending = titleTimer \? lookupEditedTitle\(\) : lookupRun;/,
    'Save does not flush a look-up still waiting on its delay, nor wait for one in flight'
  );
  assert.match(sheet, /await pending\.catch\(\(\) => \{\}\);/, 'Save does not await the look-up');
  assert.match(
    sheet,
    /if \(!titleHint\.hidden\) return;/,
    'Save writes the old name while an offer is on screen'
  );
  assert.match(sheet, /if \(sheetClosed\) return;/, 'a Save resuming after the sheet closed still writes');
});

test('a refused save clears the offer and names the bookmark that holds the address', () => {
  const sheet = editSheet();

  assert.match(
    sheet,
    /catch \(problem\) \{[\s\S]*?hideTitleHint\(\);/,
    'the offer stays on screen beside a save that cannot succeed'
  );
  assert.match(
    sheet,
    /problem\?\.code === 'DUPLICATE' && problem\.existingId/,
    'the duplicate message does not say which bookmark already holds the address'
  );
  assert.match(sheet, /already kept as/, 'the duplicate sentence does not name the existing bookmark');
});

test('a locked vault does not turn a late icon answer into a thrown error', () => {
  assert.match(
    source,
    /return state\.document\?\.bookmarks\.find\(\(bookmark\) => bookmark\.id === id\) \?\? null;/,
    'findBookmark still reads state.document.bookmarks unguarded, so a lock mid-fetch throws'
  );
});

test('the offer sentence is the live region, not the buttons around it', () => {
  const sheet = editSheet();

  assert.match(
    sheet,
    /const titleHintText = el\('span', \{\s*class: 'title-hint-text',\s*role: 'status',\s*'aria-live': 'polite'\s*\}\);/,
    'the live region is not the offer sentence alone'
  );
  assert.match(
    sheet,
    /el\('div', \{ class: 'title-hint', hidden: true \}, \[/,
    'the choices still sit inside the live region'
  );
});
