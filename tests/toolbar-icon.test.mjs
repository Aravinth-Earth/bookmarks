/**
 * The toolbar hides its icons on wide screens, where the buttons carry words.
 *
 * A button with no label and no icon is an empty box with a tooltip — which is what the sync indicator was: the
 * stylesheet hides `.button-icon` and only the view toggle re-showed its own. This keeps that from happening again.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(join(ROOT, 'public/bookmarks.css'), 'utf8');
const html = readFileSync(join(ROOT, 'public/index.html'), 'utf8');

test('the toolbar hides icons by default, and each icon-only button re-shows its own', () => {
  assert.match(css, /\.button-icon\s*\{\s*display: none;/, 'the default is stated once');
  for (const id of ['view-toggle', 'sync-indicator']) {
    const block = css.split('\n').join(' ');
    assert.match(block, new RegExp(`\\\.${id} \\.button-icon \\{\\s*display: block`), `${id} shows its icon`);
  }
});

test('the sync button has a name of its own, so the icon is not the only signal', () => {
  const button = html.match(/<button id="sync-indicator"[^>]*>/)?.[0] ?? '';
  assert.match(button, /aria-label="[^"]+"/, 'it carries a label');
  assert.match(button, /title="[^"]+"/, 'and the same words as a title');
});

test('the sync button is a control, not a lamp', () => {
  const source = readFileSync(join(ROOT, 'public/app.js'), 'utf8');
  assert.match(source, /syncIndicator\.addEventListener\('click'/, 'a press does something');
  assert.match(source, /await toggleSyncEnabled\(\)/, 'and it is the same action the Settings row runs');
  assert.match(source, /'Turn sync off'|'Turn sync on'/, 'the label says what a press will do');
});
