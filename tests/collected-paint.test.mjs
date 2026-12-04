/**
 * A reply that arrives before the paint is not remembered as painted.
 *
 * The fingerprint of the last snapshot decides whether a poll costs anything. Recorded before the paint, an answer
 * that landed while the vault was still opening was kept without being drawn, and every later poll then matched its
 * own fingerprint and returned early: the section stayed empty for the whole session. This is a source-order guard
 * because the race needs an unlock to happen inside a poll, which no unit test can time.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function body(source, name) {
  const start = source.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `${name} is missing from app.js`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(open, index + 1);
  }
  throw new Error(`${name} has no closing brace`);
}

test('the fingerprint is written after the paint, never before it', () => {
  const source = body(APP, 'loadCollected');

  const painted = source.indexOf('renderCollected();');
  const remembered = source.indexOf('collectedFingerprint = key;', painted);
  const counted = source.indexOf('collectedFingerprint = key;');

  assert.notEqual(painted, -1, 'the answer is drawn');
  assert.ok(remembered > painted, 'the fingerprint follows the paint it describes');
  assert.ok(counted > source.indexOf('collectedSnapshot = next;'), 'nothing is remembered before the snapshot it fingerprints');

  /* The early return compares against the fingerprint, so a dangling write before the paint would silence the poll. */
  const early = source.indexOf('if (key === collectedFingerprint');
  assert.ok(early !== -1 && early < source.indexOf('collectedSnapshot = next;'), 'the poll still short-circuits on an unchanged answer');
});
