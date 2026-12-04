/**
 * The version a person reports has to be text they can read and copy.
 *
 * It was kept for the session and written to `vaultStatus.title` — a hover tooltip on the count line: not selectable,
 * not reachable on a phone, and in no Settings row. The friend kit asks for a version, and this is the one field the
 * page already knows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(ROOT, 'public/app.js'), 'utf8');

test('the version is a Settings row, stated as text', () => {
  assert.match(source, /'App version'/, 'Settings has a row named for it');
  assert.match(source, /Version \$\{runningVersion\}/, 'the row states the version as selectable text');
  assert.match(source, /data-setting="version"|setting: 'version'/, 'the row can repaint when a late answer arrives');
});

test('a failed answer leaves the version unstated rather than guessed', () => {
  assert.match(source, /if \(runningVersion === ''\) void loadVersion\(\);/, 'the sheet asks again rather than inventing');
  assert.doesNotMatch(source, /runningVersion = '[0-9]/, 'no version is written into the source');
});
