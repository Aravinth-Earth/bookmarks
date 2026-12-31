/**
 * Build a development copy of the extension with the local vault bridge enabled.
 *
 * The parcel that ships is deliberately unable to run on loopback: a page served by any local app must not be able to
 * ask the worker for the collected list. A developer testing against `wrangler dev` needs that bridge, so this copies
 * `extension/` to a scratch folder and adds `http://127.0.0.1/*` to the content script there. The source stays safe
 * and the exception lives only in the build this script writes.
 *
 * `tests/e2e/fixtures.mjs` uses the same builder, so the browser suite exercises the real manifest plus one reviewed
 * development-only match.
 */

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { firefoxManifest } from './package-extension.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_OUT = join(ROOT, 'dist', 'extension-dev');
const FIREFOX_OUT = join(ROOT, 'dist', 'extension-dev-firefox');
const LOOPBACK_MATCH = 'http://127.0.0.1/*';

export function buildDevExtension({
  outDir,
  localOrigin = 'http://127.0.0.1:8787',
  browser = 'chromium'
} = {}) {
  const target = outDir ?? (browser === 'firefox' ? FIREFOX_OUT : DEFAULT_OUT);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(ROOT, 'extension'), target, { recursive: true });

  const manifestPath = join(target, 'manifest.json');
  let manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const script of manifest.content_scripts ?? []) {
    if (!Array.isArray(script.matches)) script.matches = [];
    if (!script.matches.includes(LOOPBACK_MATCH)) script.matches.push(LOOPBACK_MATCH);
  }
  /* Firefox loads an MV3 add-on as an event page and wants its own id, as the shipped Firefox parcel does. */
  if (browser === 'firefox') manifest = firefoxManifest(manifest);

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  /* A match pattern cannot carry a port, so the toolbar's address cannot come from the manifest.
     This copy gets the origin the server actually runs on; the shipped bytes are untouched. */
  const workerPath = join(target, 'background.js');
  const worker = readFileSync(workerPath, 'utf8');
  const home = `${new URL(localOrigin).origin}/`;
  const patched = worker.replace(
    /const VAULT_HOME_URL = \(\(\) => \{[\s\S]*?\}\)\(\);/,
    `const VAULT_HOME_URL = ${JSON.stringify(home)};`
  );
  if (patched === worker) {
    throw new Error('dev-extension: background.js no longer carries the VAULT_HOME_URL block');
  }
  writeFileSync(workerPath, patched);

  return target;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const at = args.indexOf(`--${name}`);
    return at === -1 ? undefined : args[at + 1];
  };
  const browser = flag('browser') ?? 'chromium';
  if (browser !== 'chromium' && browser !== 'firefox') throw new Error(`--browser must be chromium or firefox`);
  const localOrigin = flag('origin') ?? process.env.LOCAL_ORIGIN;
  console.log(buildDevExtension({ browser, ...(localOrigin ? { localOrigin } : {}) }));
}
