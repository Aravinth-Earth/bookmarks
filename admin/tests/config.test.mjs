/**
 * The Worker's configuration, read as text: request logging must stay off.
 *
 * The sign-in callback URL carries a live authorization code and the state value as query
 * parameters. An invocation log kept by the Worker would hold both after the exchange, which
 * contradicts the rule that the code is never logged or stored. So `[observability]` must stay
 * disabled, and nothing inside that block may turn logging back on. `wrangler tail` is the
 * deliberate way to watch a request, and it keeps nothing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CONFIG = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');

/** The assignments of a table block, comments and blank lines dropped. */
function block(name) {
  const lines = CONFIG.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `[${name}]`);
  assert.notEqual(start, -1, `wrangler.toml has no [${name}] table`);

  const body = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) break;
    const code = trimmed.split('#')[0].trim();
    if (code !== '') body.push(code);
  }
  return body;
}

function value(body, key) {
  const matches = body.filter((line) => new RegExp(`^${key}\\s*=`).test(line));
  assert.equal(matches.length, 1, `[observability] must set ${key} exactly once`);
  return matches[0].slice(matches[0].indexOf('=') + 1).trim();
}

test('[observability] states logs and traces off, one switch at a time', () => {
  /* `enabled = false` alone was read as "not configured" by a deploy, and the platform default (on) applied — so the
     block names each switch, and each one is false. */
  assert.equal(value(block('observability'), 'enabled'), 'true', 'the block itself must be present to be read');
  assert.equal(value(block('observability.logs'), 'enabled'), 'false');
  assert.equal(value(block('observability.logs'), 'invocation_logs'), 'false');
  assert.equal(value(block('observability.logs'), 'persist'), 'false');
  assert.equal(value(block('observability.traces'), 'enabled'), 'false');
  assert.equal(value(block('observability.traces'), 'persist'), 'false');
});

test('[observability] holds no line that turns a switch back on', () => {
  const enabling = [...block('observability'), ...block('observability.logs'), ...block('observability.traces')].filter(
    (line) => /^(invocation_logs|enabled|persist)\s*=\s*true$/i.test(line)
  );

  /* `[observability] enabled = true` is the umbrella that must exist; every switch under it is off. */
  assert.deepEqual(enabling, ['enabled = true']);
});
