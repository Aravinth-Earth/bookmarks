/**
 * The browser-bundle guard, tested against copies of the real tree.
 *
 * Each case runs `scripts/check.mjs` in its own copy of the repository with one violation planted,
 * so what is asserted is the guard's behaviour rather than a hand-written stub of it. The copy
 * leaves `.git` and `node_modules` behind: the guard reads files and parses them with `node
 * --check`, and needs neither.
 *
 * `index.html` is also a file the offline shell precaches, so planting a tag in it changes the
 * cache digest as well. Each case therefore asserts the line it is about rather than only the exit
 * status: a guard that lost the rule would still fail on the digest, and only the message shows
 * which rule answered.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const skipped = new Set(['.git', 'node_modules']);

function copyOfTree(t) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  cpSync(root, dir, {
    recursive: true,
    filter: (path) => !skipped.has(relative(root, path).split(sep)[0])
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function guard(dir) {
  try {
    const stdout = execFileSync(process.execPath, ['scripts/check.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe'
    });
    return { status: 0, output: stdout };
  } catch (error) {
    return { status: error.status, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

function plant(dir, file, before, added) {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.includes(before), `${file} no longer contains ${before}, so this case cannot plant`);
  writeFileSync(path, text.replace(before, `${added}${before}`));
}

/* The deployment the repository describes is the one this work is for: a known group, not one
   account and not an open server. Read here as well as guarded in check.mjs, because the guard
   can only prove what it is asked to and this is the state the friends actually receive. */
test('the shipped deployment carries no seat number and no second admission flag', () => {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const vars = config.split(/^\[vars\]$/m)[1]?.split(/^\[[^\]]+\]$/m)[0] ?? '';

  assert.equal(
    /^[ \t]*MAX_ACCOUNTS[ \t]*=/m.test(vars),
    false,
    'how many seats a deployment sells is set on the deployment, not written in the repository'
  );
  assert.equal(
    /^[ \t]*INVITES_REQUIRED[ \t]*=/m.test(vars),
    false,
    'invite-only is the code path, not a var that can be turned off'
  );
});

test('a one-account deployment fails the guard', (t) => {
  const dir = copyOfTree(t);
  /* The cap is a deployment secret now, so the case plants the number the way a deployment might still
     carry it: a line in [vars] that the guard has to refuse. */
  const path = join(dir, 'wrangler.toml');
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace(/^\[vars\]$/m, '[vars]\nMAX_ACCOUNTS = "1"'));

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /group: MAX_ACCOUNTS is 1, below the floor of 11/);
});

test('an inline script that builds a host from parts fails the guard', (t) => {
  const dir = copyOfTree(t);
  plant(
    dir,
    'public/index.html',
    '</body>',
    `<script>const h='cdn.exa'+'mple';fetch('https://'+h)</script>\n`
  );

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /inline <script>/);
});

test('a script the page does not allowlist fails the guard', (t) => {
  const dir = copyOfTree(t);
  plant(dir, 'public/index.html', '</body>', '<script src="/new.js"></script>\n');

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /not in the page's allowlist/);
});

test('markup a Worker returns is scanned like the page', (t) => {
  const dir = copyOfTree(t);
  const worker = join(dir, 'src/index.js');
  const text = readFileSync(worker, 'utf8');
  writeFileSync(
    worker,
    `${text}\nconst injected = '<script>fetch("https://cdn.example/x")</script>';\n`
  );

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /src\/index\.js: inline <script>/);
});

/** Rewrite the alert rule in the copy, so a case can plant one drift in it. */
function editRule(dir, edit) {
  const path = join(dir, 'alerts/signin-failures.json');
  const rule = JSON.parse(readFileSync(path, 'utf8'));
  edit(rule);
  writeFileSync(path, `${JSON.stringify(rule, null, 2)}\n`);
}

test('an alert rule that would fire on a single failure fails the guard', (t) => {
  const dir = copyOfTree(t);
  editRule(dir, (rule) => {
    rule.threshold = 1;
  });

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alerts: the rule fires at 1 failures/);
});

test('an alert rule that counts an event the Worker no longer writes fails the guard', (t) => {
  const dir = copyOfTree(t);
  editRule(dir, (rule) => {
    rule.events = rule.events.map((name) => (name === 'signin_locked' ? 'signin_lock' : name));
  });

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alerts: the rule counts "signin_lock", which src\/ never writes/);
});

test('an alert rule that stopped counting locks fails the guard', (t) => {
  const dir = copyOfTree(t);
  editRule(dir, (rule) => {
    rule.events = rule.events.filter((name) => name !== 'signin_locked');
  });

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alerts: the rule does not count signin_locked/);
});

test('an alert rule that counts every signin_failed reason fails the guard', (t) => {
  const dir = copyOfTree(t);
  editRule(dir, (rule) => {
    delete rule.filters.signin_failed;
  });

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alerts: signin_failed is not narrowed to bad_proof/);
});

test('an alert rule that also counts a reason that is not a guess fails the guard', (t) => {
  const dir = copyOfTree(t);
  editRule(dir, (rule) => {
    rule.filters.signin_failed.reason.push('no_account');
  });

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alerts: signin_failed also counts no_account/);
});

test('an alert rule grouped by the source instead of the account fails the guard', (t) => {
  const dir = copyOfTree(t);
  editRule(dir, (rule) => {
    rule.group_by = ['source'];
  });

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alerts: the rule is not grouped by the account digest/);
});

/* The deploy path runs the guard and the suite through `[build]`. A server deployed by Workers
   Builds never runs `npm run deploy`, so a pull request's CI being green says nothing about what
   the merge build did; this is the one place the repository can put its own gate on that path. */
test('a deploy with no build step fails the guard', (t) => {
  const dir = copyOfTree(t);
  const path = join(dir, 'wrangler.toml');
  const text = readFileSync(path, 'utf8');
  assert.match(text, /^\[build\]$/m, 'wrangler.toml no longer declares [build], so this case cannot plant');
  writeFileSync(path, text.replace(/^\[build\]\n(?:[^\n]*\n)*?(?=^\[)/m, ''));

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /deploy: wrangler\.toml has no \[build\] block/);
});

test('a build step that runs the guard but not the tests fails the guard', (t) => {
  const dir = copyOfTree(t);
  const path = join(dir, 'wrangler.toml');
  const text = readFileSync(path, 'utf8');
  const amended = text.replace(
    /^command = "npm run check && npm test"$/m,
    'command = "npm run check"'
  );
  assert.notEqual(amended, text, 'wrangler.toml no longer names the build command, so this case cannot plant');
  writeFileSync(path, amended);

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /does not run `npm test`/);
});

/* What the server can learn is a disclosure, so the README's inventory and the stores have to
   agree. A key added to either object without a line in the section is a fact kept about a person
   that nobody wrote down. */
test('a missing list of what the server keeps fails the guard', (t) => {
  const dir = copyOfTree(t);
  const path = join(dir, 'README.md');
  const text = readFileSync(path, 'utf8');
  const stripped = text.replace(/^## What the server can learn\s*$([\s\S]*?)(?=^## )/m, '');
  assert.notEqual(stripped, text, 'README.md has no section to remove, so this case cannot plant');
  writeFileSync(path, stripped);

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /what the server can learn: README\.md has no/);
});

test('a stored key the inventory does not name fails the guard', (t) => {
  const dir = copyOfTree(t);
  const worker = join(dir, 'src/vault.js');
  writeFileSync(worker, `${readFileSync(worker, 'utf8')}\nstorage.put('brand-new-key', 1);\n`);

  const result = guard(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /what the server can learn: src\/vault\.js stores "brand-new-key"/);
});

test('an unmodified copy passes the guard', (t) => {
  const dir = copyOfTree(t);

  const result = guard(dir);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /check passed/);
});
