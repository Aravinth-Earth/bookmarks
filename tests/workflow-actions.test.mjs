import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/* A workflow that names an action by tag runs whatever that tag points at the moment the job
   starts. The tag is mutable: whoever can write to the action's repository can move it, and this
   repository's CI then runs their code with the permissions the job declared — the same run whose
   green tick is treated as the proof a change is safe. A commit id cannot be moved, so every
   `uses:` here must name one.

   The version is kept as a trailing comment rather than dropped, because that is the form
   Dependabot updates: it moves the commit and the comment together, so a pin that never moves is
   not mistaken for a pin that is current. */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workflowDir = join(root, '.github', 'workflows');
const dependabotFile = join(root, '.github', 'dependabot.yml');

const workflowFiles = existsSync(workflowDir)
  ? readdirSync(workflowDir).filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  : [];

/* One `uses:` line, read whole: the value without a trailing comment, and the comment itself. A
   step is written either as `- uses: x` or as `uses:` under a `name:`, and both are read. */
function usesEntries(file) {
  const entries = [];
  const lines = readFileSync(file, 'utf8').split('\n');

  lines.forEach((line, index) => {
    const match = line.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)\s*(?:#\s*(.*))?$/);
    if (match) entries.push({ value: match[1], comment: (match[2] ?? '').trim(), line: index + 1 });
  });

  return entries;
}

const entries = workflowFiles.flatMap((name) =>
  usesEntries(join(workflowDir, name)).map((entry) => ({ ...entry, file: name }))
);

test('the scan finds workflows that run actions, so the rules below are not reading nothing', () => {
  assert.ok(workflowFiles.length > 0, 'no workflow files under .github/workflows');
  assert.ok(entries.length > 0, 'no `uses:` line in any workflow, so the pin rule checked nothing');
});

test('every action is a commit id, not a tag that can be moved under it', () => {
  const unpinned = entries
    .filter((entry) => !entry.value.startsWith('./'))
    .filter((entry) => !/^[^@\s]+@[0-9a-f]{40}$/.test(entry.value))
    .map((entry) => `${entry.file}:${entry.line}: ${entry.value}`);

  assert.deepEqual(unpinned, [], `actions named by a mutable ref:\n  ${unpinned.join('\n  ')}`);
});

test('a pin says which release it is, so an update is a version and not a mystery', () => {
  const unlabelled = entries
    .filter((entry) => !entry.value.startsWith('./'))
    .filter((entry) => !/^v\d+\.\d+\.\d+\b/.test(entry.comment))
    .map((entry) => `${entry.file}:${entry.line}: ${entry.value} ${entry.comment}`);

  assert.deepEqual(unlabelled, [], `pins with no version comment:\n  ${unlabelled.join('\n  ')}`);
});

test('dependabot moves the pins, so a pinned commit is not a commit that never moves again', () => {
  assert.ok(existsSync(dependabotFile), '.github/dependabot.yml is missing, so nothing updates a pin');

  const text = readFileSync(dependabotFile, 'utf8');
  assert.match(text, /^version:\s*2\s*$/m, 'dependabot.yml does not declare version: 2');

  /* The file is read as a list of update blocks rather than as YAML, because the repository has no
     parser and the shape below is all a block needs to be honest: an ecosystem, a directory, and a
     schedule. A block with an ecosystem but no interval opens no pull request at all. */
  const blocks = text
    .split(/\n\s*-\s*package-ecosystem:/)
    .slice(1)
    .map((part) => part.split(/\n\s*-\s*package-ecosystem:/)[0]);

  assert.ok(blocks.length > 0, 'dependabot.yml declares no update entry');

  const ecosystems = blocks.map((block) => block.split('\n')[0].trim().replace(/^["']|["']$/g, ''));
  assert.ok(
    ecosystems.includes('github-actions'),
    `dependabot.yml does not watch github-actions (found: ${ecosystems.join(', ') || 'none'})`
  );

  for (const [index, block] of blocks.entries()) {
    const where = `dependabot.yml entry ${index + 1} (${ecosystems[index]})`;
    assert.match(block, /^\s*directory:/m, `${where} names no directory`);
    assert.match(block, /^\s*interval:\s*(daily|weekly|monthly)\s*$/m, `${where} has no schedule interval`);
  }
});
