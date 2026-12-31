/**
 * Render the release body for the optional extension from a real build.
 *
 * The parcel is built first, then its version, file name, byte count, entry count and digest are
 * substituted into `docs/release-notes-template.md`. Nothing here is typed by hand.
 */

import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildExtensionZip } from './package-extension.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export function buildReleaseBody({ outDir } = {}) {
  const built = buildExtensionZip({ outDir });
  const sha256 = createHash('sha256').update(built.bytes).digest('hex');

  const template = readFileSync(join(ROOT, 'docs', 'release-notes-template.md'), 'utf8');

  const size = built.bytes.length;
  const files = built.entries.length;
  const file = basename(built.file);
  const version = built.version;

  const replacements = {
    '{{TAG}}': `extension-v${version}`,
    '{{VERSION}}': version,
    '{{FILE}}': file,
    '{{FIREFOX_FILE}}': `bookmarks-extension-firefox-${version}.zip`,
    '{{SIZE}}': size.toLocaleString('en-US'),
    '{{FILES}}': String(files),
    '{{SHA256}}': sha256
  };

  let body = template;
  for (const [placeholder, value] of Object.entries(replacements)) {
    body = body.split(placeholder).join(value);
  }

  if (body.includes('{{')) {
    throw new Error('release body: an unreplaced placeholder remains');
  }

  return { body, version, file, size, files, sha256 };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { body } = buildReleaseBody();
    if (body.includes('{{')) {
      console.error('release body: an unreplaced placeholder remains');
      process.exit(1);
    }
    process.stdout.write(body);
  } catch (error) {
    console.error(error?.message ?? error);
    process.exit(1);
  }
}
