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

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_OUT = join(ROOT, 'dist', 'extension-dev');
const LOOPBACK_MATCH = 'http://127.0.0.1/*';

export function buildDevExtension({ outDir = DEFAULT_OUT } = {}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dirname(outDir), { recursive: true });
  cpSync(join(ROOT, 'extension'), outDir, { recursive: true });

  const manifestPath = join(outDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const script of manifest.content_scripts ?? []) {
    if (!Array.isArray(script.matches)) script.matches = [];
    if (!script.matches.includes(LOOPBACK_MATCH)) script.matches.push(LOOPBACK_MATCH);
  }

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return outDir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(buildDevExtension());
}
