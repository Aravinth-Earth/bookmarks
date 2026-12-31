/**
 * The extension parcel: what goes in, and what it looks like when it is opened again.
 *
 * The claim is two things at once — the zip contains every file in `extension/` and nothing from
 * outside it, and two builds of the same checkout are the same bytes. Both are read back out of
 * the archive here rather than trusted: the central directory is parsed, and every entry's bytes
 * are compared with the file on disk.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { buildExtensionZip } from '../scripts/package-extension.mjs';
import { buildDevExtension } from '../scripts/dev-extension.mjs';
import { buildReleaseBody } from '../scripts/release-body.mjs';
import { EXTENSION_RELEASE } from '../src/docs.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXTENSION = join(ROOT, 'extension');

function walk(directory, base = directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  )) {
    const path = join(directory, entry.name);
    if (lstatSync(path).isDirectory()) files.push(...walk(path, base));
    else files.push(relative(base, path).split(sep).join('/'));
  }
  return files;
}

/** Read a stored zip back: every central entry, and the bytes its local header points at. */
function readZip(buffer) {
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50, 'the archive ends with a central directory record');

  const count = buffer.readUInt16LE(end + 10);
  const size = buffer.readUInt32LE(end + 12);
  const offset = buffer.readUInt32LE(end + 16);

  const entries = [];
  let cursor = offset;
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50, `central entry ${index} has its signature`);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `${name} has its local header`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(dataStart, dataStart + uncompressed);

    entries.push({ name, method, crc, compressed, uncompressed, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  assert.equal(cursor, offset + size, 'the central directory is exactly as long as it says');
  return entries;
}

test('the parcel is every file under extension/ and nothing else', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'bookmarks-parcel-'));
  const built = buildExtensionZip({ outDir });

  const manifest = JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8'));
  assert.equal(built.file, join(outDir, `bookmarks-extension-${manifest.version}.zip`));
  assert.deepEqual(built.entries, walk(EXTENSION));

  const entries = readZip(built.bytes);
  assert.deepEqual(entries.map((entry) => entry.name), walk(EXTENSION));

  for (const entry of entries) {
    assert.ok(!entry.name.startsWith('/') && !entry.name.split('/').includes('..'), `${entry.name} is relative`);
    assert.equal(entry.method, 0, `${entry.name} is stored`);
    assert.equal(entry.compressed, entry.uncompressed, `${entry.name} is not compressed`);
    assert.equal(entry.uncompressed, entry.data.length, `${entry.name} has the length it declares`);
    assert.deepEqual(entry.data, readFileSync(join(EXTENSION, ...entry.name.split('/'))), `${entry.name} is the file on disk`);
  }

  /* The files the browser actually loads are in it, not merely some files. */
  for (const wanted of ['manifest.json', 'background.js', 'bridge.js', 'icons/16.png', 'icons/128.png']) {
    assert.ok(built.entries.includes(wanted), `${wanted} is in the parcel`);
  }
});

test('the parcel has no bridge for a loopback page', () => {
  const built = buildExtensionZip({ outDir: mkdtempSync(join(tmpdir(), 'bookmarks-parcel-safe-')) });
  const manifestEntry = readZip(built.bytes).find((entry) => entry.name === 'manifest.json');
  assert.ok(manifestEntry, 'the parcel has a manifest');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  for (const script of manifest.content_scripts ?? []) {
    assert.ok(
      !(script.matches ?? []).some((match) => match.includes('127.0.0.1') || match.includes('localhost')),
      'the shipped bridge is injected only on the vault origin'
    );
  }
});

test('the development build adds the loopback bridge without changing the source manifest', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'bookmarks-extension-dev-'));
  buildDevExtension({ outDir });

  const source = JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8'));
  const dev = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  const matches = dev.content_scripts.flatMap((script) => script.matches ?? []);

  assert.ok(matches.includes('http://127.0.0.1/*'), 'the development copy carries the local vault');
  assert.ok(
    !source.content_scripts.flatMap((script) => script.matches ?? []).some((match) => match.includes('127.0.0.1')),
    'the source manifest stays store-safe'
  );
  assert.equal(dev.version, source.version, 'the development copy is the same build');
});

test('the development build for Firefox carries the event page, the add-on id and the local bridge', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'bookmarks-extension-dev-ff-'));
  buildDevExtension({ outDir, browser: 'firefox', localOrigin: 'http://127.0.0.1:8791' });

  const dev = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  const worker = readFileSync(join(outDir, 'background.js'), 'utf8');
  const matches = dev.content_scripts.flatMap((script) => script.matches ?? []);

  assert.deepEqual(dev.background.scripts, ['background.js'], 'Firefox runs the worker as an event page');
  assert.equal(dev.background.service_worker, undefined);
  assert.equal(dev.browser_specific_settings.gecko.id, 'bookmarks-collected-links@332321.xyz');
  assert.ok(matches.includes('http://127.0.0.1/*'), 'the development copy carries the local vault');
  assert.ok((dev.host_permissions ?? []).includes('http://127.0.0.1/*'));
  assert.ok(worker.includes('"http://127.0.0.1:8791/"'), 'the toolbar opens the local server');
});

test('two builds of the same checkout are the same bytes', () => {
  const first = buildExtensionZip({ outDir: mkdtempSync(join(tmpdir(), 'bookmarks-parcel-a-')) });
  const second = buildExtensionZip({ outDir: mkdtempSync(join(tmpdir(), 'bookmarks-parcel-b-')) });
  assert.deepEqual(first.bytes, second.bytes);
});

test('a symlink is refused rather than followed out of the repository', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'bookmarks-parcel-fixture-'));
  writeFileSync(join(fixture, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.0.0' }));
  writeFileSync(join(fixture, 'outside.js'), '// in the fixture\n');
  const linked = join(fixture, 'linked.js');
  symlinkSync(join(fixture, 'outside.js'), linked);
  mkdirSync(join(fixture, 'icons'));

  assert.throws(() => buildExtensionZip({ extensionDir: fixture, outDir: join(fixture, 'dist') }), /symlink/);
});


/*
 * The release body is generated from a real build, so the version, file name, byte count, entry
 * count and digest it states are the ones this checkout actually produces.
 */
test('the release body states the parcel this checkout builds', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'bookmarks-parcel-release-'));
  const built = buildExtensionZip({ outDir });
  const digest = createHash('sha256').update(built.bytes).digest('hex');

  const release = buildReleaseBody({ outDir });

  assert.equal(release.version, built.version, 'the stated version is the manifest version');
  assert.equal(release.file, basename(built.file), 'the stated file is the one the build writes');
  assert.equal(release.size, built.bytes.length, 'the stated size is the parcel bytes');
  assert.equal(release.files, built.entries.length, 'the stated file count is the parcel entries');
  assert.equal(release.sha256, digest, 'the stated digest is the parcel this checkout builds');
  assert.equal(release.sha256, EXTENSION_RELEASE.sha256, 'the guide states the digest of this build');
  assert.equal(release.size, EXTENSION_RELEASE.bytes, 'the guide states the size of this build');
  assert.equal(release.version, EXTENSION_RELEASE.version, 'the guide states the version of this build');

  assert.ok(release.body.includes(release.version), 'the body states the version');
  assert.ok(release.body.includes(release.file), 'the body states the file name');
  assert.ok(release.body.includes(release.size.toLocaleString('en-US')), 'the body states the byte count');
  assert.ok(release.body.includes(String(release.files)), 'the body states the entry count');
  assert.ok(release.body.includes(release.sha256), 'the body states the SHA-256');
  assert.ok(!release.body.includes('{{'), 'no placeholder survives');

  /* Both browser families are named, and the install steps point at the one guide rather than at a copy. */
  assert.ok(release.body.includes(`bookmarks-extension-firefox-${release.version}.zip`), 'the body names the Firefox parcel');
  assert.ok(release.body.includes('https://bookmarks.332321.xyz/docs/releases'), 'the body points at the install guide');
  assert.ok(!release.body.includes('INSTALL.md'), 'the body does not duplicate the zip guide');
});

test('the release workflow builds and publishes both parcels', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /npm run package:extension\b/);
  assert.match(workflow, /npm run package:extension:firefox/);
  assert.match(workflow, /for file in bookmarks-extension-\*\.zip/);
});

/*
 * "Load unpacked" is a browser reading a folder, not a checkout, and that folder is whatever a file manager made of
 * the zip. The install guide's first rule — the folder must hold `manifest.json` itself — is therefore a property of
 * the archive: an entry named `bookmarks-extension-0.2.5/manifest.json` unpacks into a folder that holds a folder,
 * and the card goes red with "manifest file is missing or unreadable". So the parcel is read back the way it will be
 * unpacked, and every file the browser is told to load has to be a name in it.
 */
test('the parcel unpacks into a folder a browser can load unpacked', () => {
  const built = buildExtensionZip({ outDir: mkdtempSync(join(tmpdir(), 'bookmarks-parcel-shape-')) });
  const names = readZip(built.bytes).map((entry) => entry.name);

  /* A name that climbs or starts at the root would land outside the folder a person chose. */
  for (const name of names) {
    assert.ok(!name.startsWith('/'), `${name} is not an absolute path`);
    assert.ok(!name.split('/').includes('..'), `${name} does not climb out of the folder`);
    assert.ok(name.split('/').every((part) => part !== ''), `${name} names a file, not a folder`);
  }

  /* The manifest at the top is the whole of step one: one level deeper and the browser finds nothing. */
  assert.ok(names.includes('manifest.json'), 'manifest.json is at the root of the parcel');

  /* Everything the manifest names is a file in the same folder: a worker, a bridge, four icons. */
  const manifest = JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8'));
  const wanted = [
    manifest.background?.service_worker,
    ...(manifest.content_scripts ?? []).flatMap((script) => script.js ?? []),
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {})
  ].filter((name) => typeof name === 'string');

  assert.ok(wanted.length > 0, 'the manifest names the files it loads');
  for (const name of wanted) assert.ok(names.includes(name), `${name} is in the parcel`);
});

test('a Firefox parcel keeps the files and declares the event page it needs', () => {
  const built = buildExtensionZip({
    outDir: mkdtempSync(join(tmpdir(), 'bookmarks-parcel-firefox-')),
    browser: 'firefox'
  });
  assert.equal(basename(built.file), `bookmarks-extension-firefox-${built.version}.zip`);

  const entries = readZip(built.bytes);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    walk(EXTENSION),
    'the same files, in the same order'
  );

  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
  assert.ok(manifestEntry, 'the parcel carries its manifest');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));

  assert.deepEqual(manifest.background, { scripts: ['background.js'], type: 'module' });
  assert.equal(manifest.minimum_chrome_version, undefined, 'Chrome-only keys are gone');
  assert.equal(
    manifest.browser_specific_settings.gecko.id,
    'bookmarks-collected-links@332321.xyz'
  );
  assert.ok(manifest.browser_specific_settings.gecko.strict_min_version, 'a floor is named');
  assert.deepEqual(
    manifest.browser_specific_settings.gecko.data_collection_permissions,
    { required: ['none'] },
    'AMO requires every new extension to declare its data collection'
  );
  assert.deepEqual(
    manifest.host_permissions,
    ['https://bookmarks.332321.xyz/*'],
    'the host the bridge runs on is a permission there'
  );

  /* The Chromium source manifest is not rewritten by a Firefox build. */
  const source = JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8'));
  assert.equal(source.background.service_worker, 'background.js', 'the source stays the Chromium one');
});
