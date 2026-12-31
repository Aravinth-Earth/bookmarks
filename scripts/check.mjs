/**
 * Guards for the browser bundle.
 *
 * The promise on the page is "no third-party anything, ever", so an accidental CDN link, font,
 * analytics snippet or vendor icon service has to fail before a deploy rather than ship. Also
 * syntax-checks every module, refuses copy that overclaims, and keeps the word list from being
 * silently truncated.
 *
 * Every absence check is paired with a presence check: a scan that inspects nothing passes
 * vacuously, which is the failure mode this file exists to prevent.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { shellProblems } from './shell-guard.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicDir = join(root, 'public');

const problems = [];

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

/* A PNG's IHDR carries its width and height as big-endian 32-bit values at bytes 16 and 20. Reading
   them here keeps the guard free of an image library, so it runs on the same node the tests do. */
function pngSize(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const assets = walk(publicDir);

/* The extension is a second parcel of browser modules. A syntax error there fails only when the worker is loaded,
   which nothing in this repository reaches, so it is parsed here with the page's own modules. */
const extensionDir = join(root, 'extension');
const extensionFiles = existsSync(extensionDir) ? walk(extensionDir) : [];
const extensionNames = extensionFiles.map((path) => relative(extensionDir, path));

/* 0. A scan over nothing proves nothing. */
if (assets.length === 0) {
  console.error(`check failed: no assets found under ${publicDir}`);
  process.exit(1);
}

/* 1. Every browser module must parse. */
for (const file of [...assets, ...extensionFiles].filter((path) => path.endsWith('.js'))) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    problems.push(`${relative(root, file)}: ${String(error.stderr || error.message).trim()}`);
  }
}

/* 2. No outbound requests to anyone but this origin. The host is compared whole, so
   `332321.xyz.attacker.example` and a `localhost` that only appears in a path cannot pass. */
/* The SVG namespace is an identifier, never a request, but the scan cannot tell the difference. */
const allowedHosts = new Set([
  'bookmarks.332321.xyz',
  'localhost',
  '127.0.0.1',
  'www.w3.org',
  /* The sitemap's XML namespace: an identifier in a schema, not a request. */
  'www.sitemaps.org'
]);
const urlPattern = /\bhttps?:\/\/[^\s"'<>)]+/gi;
/* `src="//host/x"` loads a third party without ever spelling a scheme. */
const protocolRelativePattern = /\b(?:src|href)\s*=\s*["']\/\/[^"']+/gi;
const bannedHosts = [
  'google-analytics',
  'googletagmanager',
  'gtag(',
  'plausible.io',
  'posthog',
  'sentry.io',
  'cdn.jsdelivr',
  'unpkg.com',
  'cdnjs',
  'goatcounter',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'icons.duckduckgo.com',
  'google.com/s2/favicons',
  'favicon.io',
  'icon.horse'
];
/* Copy that would be a lie: the sealed blob does go to this Worker, the icon route learns a
   hostname, and the server keeps an account record beside the blob. Each sentence below said
   otherwise once; the list keeps the exact wording out of the page. */
const bannedCopy = [
  'no data sent anywhere',
  'no data ever leaves',
  'nothing leaves your device',
  'completely anonymous',
  'nothing is sent anywhere',
  'only ever holds a sealed blob',
  'only ever holds the sealed blob',
  'each site is asked once, by this server',
  'cached at the edge for 30 days',
  'never appears in a url that platform logs record',
  'does not appear in a request path that platform logs record',
  'no third party ever learns that this vault contains that site',
  'no third-party anything',
  'nothing else identifies you',
  /* The old model: a timed free sync. The local vault is free forever and only the hosted copy
     is paid, so copy that puts an end date on sync is a claim the product does not make. */
  '30 days',
  'read-only week',
  'free trial',
  'trial ends',
  'trial has ended',
  'trial period',
  'free sync has ended',
  '7 days read-only'
];
/* Nothing personal belongs in a page strangers load. One address is deliberately public: the
   owner's support address in the disabled-vault sentence. It is removed before the scan, so every
   other mention of the name or the personal domain is still refused. */
const personal = ['aravinth', '@332321.xyz', 'simplelogin'];
const SUPPORT_ADDRESS = 'aravinth@332321.xyz';

for (const file of assets) {
  /* A release zip is a container of files this repository authored, not a page anyone reads: scanning its compressed
     bytes as prose finds phrases that are not on any page. The release page's own copy is scanned like every other page. */
  if (file.endsWith('.zip')) continue;
  /* A translation dictionary repeats the English source strings as lookup keys; the copy in the
     source files is scanned there, and the dictionary adds no new claim of its own. */
  if (/[\\/](i18n-[a-z]{2}\.js|locales[\\/][a-z]{2}\.json)$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
  /* Rendered whitespace collapses, so a phrase split across a line break still reads as itself. */
  const flat = text.toLowerCase().replace(/\s+/g, ' ');

  for (const match of text.matchAll(urlPattern)) {
    /* A template literal builds a URL from a variable, so it names no fixed host to check. */
    if (match[0].includes('${')) continue;

    let host;
    try {
      host = new URL(match[0]).hostname.toLowerCase();
    } catch {
      problems.push(`${relative(root, file)}: unparseable URL ${match[0]}`);
      continue;
    }
    if (allowedHosts.has(host)) continue;
    problems.push(`${relative(root, file)}: external URL ${match[0]}`);
    break;
  }

  for (const match of text.matchAll(protocolRelativePattern)) {
    problems.push(`${relative(root, file)}: protocol-relative URL ${match[0].trim()}`);
    break;
  }

  for (const banned of bannedHosts) {
    if (flat.includes(banned)) problems.push(`${relative(root, file)}: contains "${banned}"`);
  }
  for (const phrase of bannedCopy) {
    if (flat.includes(phrase)) problems.push(`${relative(root, file)}: overclaiming copy "${phrase}"`);
  }
  const withoutSupport = flat.split(SUPPORT_ADDRESS).join('');
  for (const who of personal) {
    if (withoutSupport.includes(who)) problems.push(`${relative(root, file)}: personal detail "${who}" in a public asset`);
  }
  /* The CSP has no 'unsafe-inline' for scripts, so an inline handler would simply not run. */
  if (file.endsWith('.html')) {
    const inline = text.match(/\son[a-z]+\s*=/gi);
    if (inline) problems.push(`${relative(root, file)}: inline event handler ${inline[0].trim()}`);
  }
}

/* 2b. The two stylesheets the page draws with are the app's own files now, not the site's. A page
   that links a path nobody ships renders unstyled and says so only in a console nobody reads, and
   these two paths used to be proxied from the site host — so the links, the files they name, and
   the absence of that host are all checked here. Neither of the two hosts that used to carry this
   app may be named in public/ again: `b.` answered with the vault itself, and `www.` answered with
   the stylesheets it borrowed. The app answers with the bytes in its own repository, on its own
   host, or it does not draw at all. */
try {
  const page = readFileSync(join(publicDir, 'index.html'), 'utf8');

  for (const name of ['tokens.css', 'themes.css']) {
    if (!page.includes(`href="/css/${name}"`)) {
      problems.push(`stylesheets: index.html does not link /css/${name}`);
    }

    const file = join(publicDir, 'css', name);
    if (!existsSync(file)) problems.push(`stylesheets: public/css/${name} is missing`);
    else if (statSync(file).size < 1000) problems.push(`stylesheets: public/css/${name} looks truncated`);
  }

  const retiredHosts = ['www.332321.xyz', 'b.332321.xyz'];
  for (const file of assets) {
    const text = readFileSync(file, 'utf8');
    const named = retiredHosts.find((host) => text.includes(host));
    if (named) {
      problems.push(`${relative(root, file)}: names ${named}, a retired host this app no longer reads from`);
      break;
    }
  }
} catch (error) {
  problems.push(`stylesheets: ${error.message}`);
}

/* 2c. The mark. One SVG is the source and the PNGs beside it are exported from it at the sizes each
   platform asks for, so the page cannot point at a size nobody exported. The app and the extension
   declare the mark in their manifests, and every entry has to name a file that really is that size. */
try {
  const page = readFileSync(join(publicDir, 'index.html'), 'utf8');
  for (const [what, needle] of [
    ['an SVG icon', 'href="/icon.svg"'],
    ['a 32px PNG icon', 'href="/favicon-32.png"'],
    ['an apple touch icon', 'href="/apple-touch-icon.png"'],
    ['the web app manifest', 'href="/manifest.webmanifest"']
  ]) {
    if (!page.includes(needle)) problems.push(`mark: index.html does not link ${what}`);
  }
  if (!page.includes('<meta name="theme-color" content="#0a0c10">')) {
    problems.push('mark: index.html names no theme colour, or one that is not the app background');
  }

  const mark = readFileSync(join(publicDir, 'icon.svg'), 'utf8');
  if (!mark.trimStart().startsWith('<svg') || !mark.includes('viewBox="0 0 64 64"')) {
    problems.push('mark: public/icon.svg is not the 64-unit source it is supposed to be');
  }

  const manifest = JSON.parse(readFileSync(join(publicDir, 'manifest.webmanifest'), 'utf8'));
  for (const [field, wanted] of [
    ['start_url', '/'],
    ['scope', '/'],
    ['display', 'standalone'],
    ['theme_color', '#0a0c10'],
    ['background_color', '#0a0c10']
  ]) {
    if (manifest[field] !== wanted) problems.push(`mark: manifest ${field} is ${JSON.stringify(manifest[field])}`);
  }

  const wantedIcons = [
    ['192x192', 'any'],
    ['512x512', 'any'],
    ['512x512', 'maskable']
  ];
  for (const [sizes, purpose] of wantedIcons) {
    const icon = (manifest.icons ?? []).find((entry) => entry.sizes === sizes && entry.purpose === purpose);
    if (!icon) {
      problems.push(`mark: manifest has no ${sizes} ${purpose} icon`);
      continue;
    }
    if (typeof icon.src !== 'string' || !icon.src.startsWith('/')) {
      problems.push(`mark: manifest icon ${sizes} is not a root-relative file`);
      continue;
    }
    const file = join(publicDir, icon.src);
    if (!existsSync(file)) {
      problems.push(`mark: manifest names ${icon.src}, which is not in public/`);
      continue;
    }
    const [wantedWidth, wantedHeight] = sizes.split('x').map(Number);
    const px = pngSize(file);
    if (!px || px.width !== wantedWidth || px.height !== wantedHeight) {
      problems.push(`mark: ${icon.src} is not ${sizes}`);
    }
  }
} catch (error) {
  problems.push(`mark: ${error.message}`);
}

/* 2d. The extension declares the same mark for its toolbar and its own install card. Chrome refuses a
   manifest whose declared icon is missing, so every entry is checked against the file's header. */
if (extensionNames.includes('manifest.json')) {
  try {
    const extensionManifest = JSON.parse(readFileSync(join(extensionDir, 'manifest.json'), 'utf8'));
    const tables = [
      ['icons', extensionManifest.icons ?? {}],
      ['action.default_icon', extensionManifest.action?.default_icon ?? {}]
    ];
    for (const [where, table] of tables) {
      const entries = Object.entries(table);
      if (entries.length === 0) problems.push(`extension: ${where} names no icon`);
      for (const [size, path] of entries) {
        if (typeof path !== 'string' || !path.startsWith('icons/') || path.includes('..')) {
          problems.push(`extension: ${where} ${size} is not a file under icons/`);
          continue;
        }
        const file = join(extensionDir, path);
        if (!existsSync(file)) {
          problems.push(`extension: ${where} names ${path}, which does not exist`);
          continue;
        }
        const px = pngSize(file);
        if (!px || px.width !== Number(size) || px.height !== Number(size)) {
          problems.push(`extension: ${path} is not ${size}px`);
        }
      }
    }
  } catch (error) {
    problems.push(`extension icons: ${error.message}`);
  }
}

/* 2e. The page loads an exact set of files. Every `<script src>` and `<link href>` in every HTML
   asset is compared against this list, and the list is the whole of it: a new script, a new
   stylesheet, or an address assembled from parts fails the guard until someone adds the value
   here on purpose. Each entry says why it is allowed to load. */
const pageReferences = new Map([
  ['/e.js', 'the first-party usage counter, same origin'],
  ['/usage/', 'the page that explains what the counter records'],
  ['/theme.js', 'applies the stored theme before the first paint'],
  ['/vendor/chart.umd.min.js', 'vendored Chart.js build that draws the insights page, served from this origin'],
  ['/app.js', 'the page module the shell boots'],
  ['/bookmarks.css', 'the app\'s own stylesheet'],
  ['/docs/docs.css', 'the guide\'s own stylesheet'],
  ['/docs/docs.js', 'the guide\'s contents filter'],
  ['/docs/img/app-list.png', 'the guide\'s picture of the list'],
  ['/docs/img/collected.png', 'the guide\'s picture of the collected section'],
  ['/docs/img/pills.png', 'the introduction\'s picture of the pill view'],
  ['/docs/img/rules.png', 'the guide\'s picture of the rules'],
  ['${section.image}', 'the image a guide section names, from the same allowlist above'],
  ['https://bookmarks.332321.xyz/about', 'the introduction\'s canonical address'],
  ['${src}', 'the picture an introduction section names, from the same allowlist above'],
  ['https://bookmarks.332321.xyz/legal', 'the legal index canonical address'],
  ['https://bookmarks.332321.xyz/legal/${page.slug}', 'the canonical address of each legal page'],
  ['https://bookmarks.332321.xyz/legal/privacy', 'the privacy page canonical address'],
  ['https://bookmarks.332321.xyz/legal/terms', 'the terms page canonical address'],
  ['https://bookmarks.332321.xyz/docs', 'the guide\'s canonical address'],
  ['https://bookmarks.332321.xyz/docs/${page.slug}', 'the canonical address of each guide page'],
  ['/css/tokens.css', 'the colour, spacing and type tokens'],
  ['/css/themes.css', 'the light and dark palettes'],
  ['/manifest.webmanifest', 'the installable app\'s manifest'],
  ['/icon.svg', 'the mark, as the scalable source'],
  ['/favicon-32.png', 'the 32px tab icon exported from that source'],
  ['/apple-touch-icon.png', 'the touch icon iOS asks for']
]);

/* One tag, read whole: the name, its attributes, and the `>` that closes it. `[^>]` spans newlines,
   so a tag broken across lines is still one tag. A quoted value is taken without its quotes and a
   bare word is taken as itself, because `src=x.js` names a file just as `src="x.js"` does. */
const markupTag = /<(script|link|iframe|img)\b([^>]*)>/gi;
const markupAttribute = /([a-z_:][-a-z0-9_:.]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/gi;

function markupTags(text) {
  const tags = [];
  for (const tag of text.matchAll(markupTag)) {
    const attributes = new Map();
    for (const attribute of tag[2].matchAll(markupAttribute)) {
      const raw = attribute[2];
      const quoted = raw.startsWith('"') || raw.startsWith("'");
      attributes.set(attribute[1].toLowerCase(), quoted ? raw.slice(1, -1) : raw);
    }
    tags.push({ name: tag[1].toLowerCase(), attributes, text: tag[0] });
  }
  return tags;
}

/* The tag rules, shared by the page's HTML and by the markup the Worker returns: a script must name
   a file from the list above and may not carry its body, and any src or href must be one of those
   values exactly. A value built from parts is not one of them, so `https://${CDN}/a.js` fails. */
function markupProblems(where, text) {
  const found = [];

  for (const tag of markupTags(text)) {
    if (tag.name === 'script' && /\$\{/.test(tag.text)) {
      found.push(`${where}: <script> attributes name a template expression, so its source is not fixed`);
      continue;
    }
    if (tag.name === 'script' && !tag.attributes.has('src')) {
      found.push(`${where}: inline <script> with no src, which the CSP refuses and this guard does not ship`);
      continue;
    }

    for (const name of ['src', 'href']) {
      const value = tag.attributes.get(name);
      if (value === undefined) continue;

      /* A host written out in markup is the shape the page's own rule already speaks about, so it
         is checked against the allowed hosts first and reported as a third party rather than as a
         missing list entry. A value built from parts holds no host to compare and fails below. */
      if (/^https?:\/\//i.test(value)) {
        let host = null;
        try {
          host = new URL(value).hostname.toLowerCase();
        } catch {
          host = null;
        }
        if (host === null) {
          found.push(`${where}: unparseable URL ${value}`);
          continue;
        }
        if (!allowedHosts.has(host)) {
          found.push(`${where}: external URL ${value}`);
          continue;
        }
      }

      if (pageReferences.has(value)) continue;
      found.push(`${where}: <${tag.name} ${name}="${value}"> is not in the page's allowlist of loadable files`);
    }
  }

  return found;
}

/* 2f. The page. Only HTML assets are scanned here; a manifest or a PNG has no tags to read, and a
   scan that inspects no file fails rather than passing on an empty reading. */
const htmlAssets = assets.filter((path) => path.endsWith('.html'));
if (htmlAssets.length === 0) {
  problems.push('markup: no HTML assets under public/, so the script and link scan inspected nothing');
}
for (const file of htmlAssets) {
  problems.push(...markupProblems(relative(root, file), readFileSync(file, 'utf8')));
}

/* 2g. The Worker returns markup of its own — the 404 page is a string in `src/index.js` — so the
   same tag rules run over every module there. Plain `http(s)://` URLs in `src/` are deliberately
   not held to the page's host list: they are values this code fetches or routes with, not markup
   a browser loads. The icon and title proxies build `https://${hostname}/` for a site they were
   asked about, the resolver is asked at `https://cloudflare-dns.com/dns-query`, and the Durable
   Object calls go to the binding origins `https://vault` and `https://registry` — none of them can
   reach a page, and adding them to the page's allowed hosts would weaken the rule that protects
   the page. A URL that does appear in a tag attribute is checked above: it must be a literal in
   the allowlist, so a template expression there is refused rather than skipped. */
const workerDir = join(root, 'src');
const workerFiles = existsSync(workerDir)
  ? walk(workerDir).filter((path) => path.endsWith('.js'))
  : [];
if (workerFiles.length === 0) {
  problems.push('markup: no Worker modules under src/, so the markup scan inspected nothing');
}
for (const file of workerFiles) {
  problems.push(...markupProblems(relative(root, file), readFileSync(file, 'utf8')));
}

/* 3. README.md makes the same promises to a reader who never opens the page, so it is held to
   the same list. It is read directly: a repository with no README fails here rather than
   passing the way an empty scan would. */
try {
  const readme = readFileSync(join(root, 'README.md'), 'utf8').toLowerCase().replace(/\s+/g, ' ');
  for (const phrase of bannedCopy) {
    if (readme.includes(phrase)) problems.push(`README.md: overclaiming copy "${phrase}"`);
  }
} catch (error) {
  problems.push(`README.md: ${error.message}`);
}

/* 4. The word list is the entropy of every vault: a truncated one silently weakens every phrase
   made after the truncation, and nothing else would notice. */
try {
  const { WORDLIST } = await import(join(publicDir, 'wordlist.js'));
  if (WORDLIST.length !== 1296) {
    problems.push(`wordlist: expected 1296 words, got ${WORDLIST.length}`);
  }
  if (new Set(WORDLIST).size !== WORDLIST.length) {
    problems.push('wordlist: a word repeats');
  }
} catch (error) {
  problems.push(`wordlist: ${error.message}`);
}

/* 5. The request limits the Worker counts are the ones wrangler.toml declares. A binding renamed
   or a threshold edited in one file only would deploy, and would count nothing. */
try {
  const { LIMITS, FETCH_CEILING } = await import(join(root, 'src/index.js'));
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const blocks = config
    .split('[[ratelimits]]')
    .slice(1)
    .map((part) => part.split('\n[[')[0]);
  const namespaces = new Set();

  for (const rule of [...Object.values(LIMITS), FETCH_CEILING]) {
    const block = blocks.find((text) => text.includes(`name = "${rule.binding}"`));
    if (!block) {
      problems.push(`limits: wrangler.toml has no [[ratelimits]] binding named ${rule.binding}`);
      continue;
    }

    const number = (field) =>
      Number(block.match(new RegExp(`\\b${field}\\s*=\\s*([0-9_]+)`))?.[1]?.replace(/_/g, ''));
    const limit = number('limit');
    const period = number('period');
    if (limit !== rule.limit || period !== rule.period) {
      problems.push(
        `limits: ${rule.binding} is limit=${limit} period=${period} in wrangler.toml, ` +
          `limit=${rule.limit} period=${rule.period} in src/index.js`
      );
    }

    const namespace = block.match(/\bnamespace_id\s*=\s*"([0-9]+)"/)?.[1];
    if (!namespace) problems.push(`limits: ${rule.binding} has no namespace_id`);
    else if (namespaces.has(namespace)) problems.push(`limits: namespace ${namespace} repeats`);
    else namespaces.add(namespace);
  }
} catch (error) {
  problems.push(`limits: ${error.message}`);
}

/* 5b. The throttle cannot be switched off by anything a deploy reads. The dev machine turns it
   off in its own `.dev.vars` so a test suite can exercise the product instead of the limiter; a
   `[vars]` entry with the same name would ship that state to everyone. */
try {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const vars = config.split(/^\[vars\]$/m)[1]?.split(/^\[[^\]]+\]$/m)[0] ?? '';
  if (/^\s*RATE_LIMIT_DISABLED\s*=/m.test(vars)) {
    problems.push('limits: [vars] carries RATE_LIMIT_DISABLED — the deployed throttle would be off');
  }
  if (/^\s*E2E\s*=/m.test(vars)) {
    problems.push('limits: [vars] carries E2E — the public invite-mint route would be on');
  }
} catch (error) {
  problems.push(`limits: ${error.message}`);
}

/* 5c. The account cap this deployment relies on is declared, and declared as a number. A missing
   entry leaves the built-in default in force, and an entry that is not a whole number refuses
   every new account — both would otherwise be found by the first visitor rather than by the
   deploy. The check reads the block itself, so a `[vars]` block that vanished fails here instead
   of passing on an empty read. */
try {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const vars = config.split(/^\[vars\]$/m)[1]?.split(/^\[[^\]]+\]$/m)[0];
  if (vars === undefined) {
    problems.push('cap: wrangler.toml has no [vars] block, so MAX_ACCOUNTS is not declared');
  } else {
    const declared = vars.match(/^[ \t]*MAX_ACCOUNTS[ \t]*=[ \t]*(.*)$/m)?.[1]?.trim();
    /* The cap is a deployment secret, so a missing value here is the expected state. When one is written
       down it is still checked, because a number in the file is a number that can drift from the deploy. */
    if (declared !== undefined && !/^"[0-9]+"$/.test(declared)) {
      problems.push(`cap: MAX_ACCOUNTS is ${declared || '(empty)'}, which is not a quoted decimal integer`);
    }
  }
} catch (error) {
  problems.push(`cap: ${error.message}`);
}

/* 5d. The account cap is a Durable Object binding, so a deployment that omits REGISTRY creates
   accounts with nothing counting them. The name and the class are checked together, because a
   renamed binding fails at runtime while the configuration still looks present; a preview is
   checked when it declares bindings of its own, since a preview that inherits nothing can create
   uncapped accounts too. */
try {
  const file = 'wrangler.toml';
  const config = readFileSync(join(root, file), 'utf8');
  const blocksUnder = (header) =>
    config
      .split(header)
      .slice(1)
      .map((part) => part.split(/^\s*\[/m)[0]);
  const bindsRegistry = (blocks) =>
    blocks.some(
      (block) =>
        /^\s*name\s*=\s*"REGISTRY"\s*$/m.test(block) &&
        /^\s*class_name\s*=\s*"Registry"\s*$/m.test(block)
    );

  if (!bindsRegistry(blocksUnder('[[durable_objects.bindings]]'))) {
    problems.push(
      `${file}: no [[durable_objects.bindings]] entry binds name = "REGISTRY" to class_name = "Registry", ` +
        'so the account cap would not exist'
    );
  }

  if (
    config.includes('[[previews.durable_objects.bindings]]') &&
    !bindsRegistry(blocksUnder('[[previews.durable_objects.bindings]]'))
  ) {
    problems.push(
      `${file}: no [[previews.durable_objects.bindings]] entry binds name = "REGISTRY" to ` +
        'class_name = "Registry", so a preview would create accounts uncapped'
    );
  }
} catch (error) {
  problems.push(`registry binding: ${error.message}`);
}

/* 5e. This Worker serves a known group, and the deploy has to say so. A cap below the floor
   leaves the friends the codes are minted for with nowhere to go. The floor is eleven seats —
   the smallest group this deployment is for. Creation is invite-only in the code, so there is
   no second flag to check. */
const GROUP_FLOOR = 11;
try {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const vars = config.split(/^\[vars\]$/m)[1]?.split(/^\[[^\]]+\]$/m)[0];

  if (vars === undefined) {
    problems.push('group: wrangler.toml has no [vars] block, so the cap is undeclared');
  } else {
    /* The shape of the value is rule 5c's: this rule reads it only when it is a quoted integer,
       so one bad line is reported once rather than twice. */
    const cap = vars.match(/^[ \t]*MAX_ACCOUNTS[ \t]*=[ \t]*"([0-9]+)"[ \t]*$/m)?.[1];
    if (cap !== undefined && Number(cap) < GROUP_FLOOR) {
      problems.push(
        `group: MAX_ACCOUNTS is ${cap}, below the floor of ${GROUP_FLOOR} ` +
          'that seats eleven invited people'
      );
    }

  }
} catch (error) {
  problems.push(`group: ${error.message}`);
}

/* 6. Invocation logging must stay off. Every account route carries `/a/<accountId>/`, and the
   invocation line is written from the request path, so a config edit that turns it back on
   publishes the id that `src/events.js` digests on purpose. The event stream is the intended
   record, and it costs nothing to keep this true. */
try {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const observability = config.match(/^\[observability\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] ?? '';
  const logs = config.match(/^\[observability\.logs\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] ?? '';

  if (!observability) {
    problems.push('logs: wrangler.toml has no [observability] block');
  } else if (!/^\s*enabled\s*=\s*true\s*$/m.test(observability)) {
    problems.push('logs: [observability] is not enabled = true, so refusals are not recorded');
  }

  if (!logs) {
    problems.push('logs: wrangler.toml has no [observability.logs] block');
  } else if (!/^\s*invocation_logs\s*=\s*false\s*$/m.test(logs)) {
    problems.push(
      'logs: [observability.logs] does not set invocation_logs = false, ' +
        'so the account id in an /a/<id>/ path would be logged with every request'
    );
  }
} catch (error) {
  problems.push(`logs: ${error.message}`);
}

/* 7. The offline shell matches the files it ships. Every module in the page's import graph is
   precached, every listed path really exists, and the cache version is the digest of those bytes.
   A new module that is left out of SHELL works on the first visit and then fails once the page is
   offline, which is the one state the page cannot report; a stale cache name does the same to a
   returning visitor and hides a security fix behind a page that reports the new version. */
try {
  const worker = readFileSync(join(publicDir, 'sw.js'), 'utf8');
  const read = (name) => {
    const file = join(publicDir, name);
    return existsSync(file) ? readFileSync(file) : null;
  };

  for (const problem of shellProblems({ swSource: worker, read })) problems.push(`shell: ${problem}`);
} catch (error) {
  problems.push(`shell: ${error.message}`);
}

/* 7b. Every named import exists where it says it comes from. `node --check` reads syntax and cannot see that a name
   was moved to another module, which is how a page can fail to load while every test passes: this walks the shell's
   own import statements and compares them with the exports of the module they name. */
try {
  const dir = join(root, 'public');
  const files = readdirSync(dir, { recursive: true })
    .map((name) => String(name))
    .filter((name) => name.endsWith('.js'));
  const exported = new Map();

  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8');
    const names = new Set();
    for (const match of source.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
      names.add(match[1]);
    }
    for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
      for (const piece of match[1].split(',')) {
        const trimmed = piece.trim();
        if (trimmed === '') continue;
        const as = trimmed.split(/\s+as\s+/);
        names.add((as[1] ?? as[0]).trim());
      }
    }
    if (/export\s+default\b/.test(source)) names.add('default');
    exported.set(name, names);
  }

  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8');
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/([^'"]+)['"]/g)) {
      const target = join(dirname(name), match[2]);
      if (!exported.has(target)) {
        problems.push(`imports: ${name} imports from ./${target}, which is not a shell module`);
        continue;
      }
      for (const piece of match[1].split(',')) {
        const trimmed = piece.trim();
        if (trimmed === '') continue;
        const [from, as] = trimmed.split(/\s+as\s+/).map((part) => part.trim());
        if (!exported.get(target).has(from)) {
          problems.push(`imports: ${name} imports ${from} from ./${target}, which does not export it`);
        }
        if (as === '') problems.push(`imports: ${name} has an empty alias for ${from}`);
      }
    }
  }
} catch (error) {
  problems.push(`imports: ${error.message}`);
}

/* 8. The extension is optional, local and silent. Every clause here is a promise made to whoever installs it:
   it asks for nothing beyond the four permissions the feature needs — tabs, storage, alarms and unlimited local
   storage, plus history for the one-time import a person asks for — it declares nothing that would let another
   origin reach it, it contacts nobody, and it names the same bridge as the page. A key this guard does not know
   about is a key nobody reviewed, so the manifest is compared against an allowed set and fails closed. */
try {
  const manifest = JSON.parse(readFileSync(join(extensionDir, 'manifest.json'), 'utf8'));

  if (manifest.manifest_version !== 3) {
    problems.push(`extension: manifest_version is ${manifest.manifest_version}, not 3`);
  }

  /* The store rejects the upload, not the review, when either of these is over its limit. Checked here so a release
     cannot reach the dashboard with a description nobody can shorten after the fact. */
  if (typeof manifest.name !== 'string' || manifest.name.length === 0 || manifest.name.length > 75) {
    problems.push(`extension: name is ${typeof manifest.name === 'string' ? manifest.name.length : 'missing'} characters, not 1–75`);
  }
  if (typeof manifest.description !== 'string' || manifest.description.length === 0 || manifest.description.length > 132) {
    problems.push(
      `extension: description is ${typeof manifest.description === 'string' ? manifest.description.length : 'missing'} characters, not 1–132`
    );
  }

  const allowedKeys = new Set([
    'manifest_version', 'name', 'version', 'description', 'minimum_chrome_version', 'permissions',
    'background', 'incognito', 'action', 'content_scripts', 'content_security_policy', 'icons', 'author'
  ]);
  const named = new Set(['optional_permissions', 'externally_connectable', 'web_accessible_resources', 'sandbox']);
  for (const key of Object.keys(manifest)) {
    if (!allowedKeys.has(key) && !named.has(key)) {
      problems.push(`extension: manifest declares "${key}", which no guard has reviewed`);
    }
  }

  /* `history` is the one broad permission here, and it is spent on a single action the person asks for: the button on
     the extension's own import page, which is the only place a request can be made with a gesture. Nothing reads
     history on a timer, at install, or before that button is pressed — and an extension that never has it installed
     simply does not hold the permission at all. */
  const allowedPermissions = new Set(['tabs', 'storage', 'alarms', 'unlimitedStorage']);
  for (const permission of manifest.permissions ?? []) {
    if (!allowedPermissions.has(permission)) {
      problems.push(`extension: manifest asks for "${permission}", which is not in the reviewed set`);
    }
  }
  if ((manifest.permissions ?? []).length === 0) {
    problems.push('extension: manifest declares no permissions, so this guard is inspecting nothing');
  }
  if ((manifest.host_permissions ?? []).length > 0) {
    problems.push('extension: manifest declares host_permissions, which is a warning it does not need');
  }

  /* One permission may be asked for later, and it is the one the import page asks for: history. Everything else that
     widens reach after review stays refused — a second origin that can message the worker, a resource any page may
     load, a sandbox. */
  const optional = manifest.optional_permissions ?? [];
  for (const permission of optional) {
    if (permission !== 'history') {
      problems.push(`extension: optional_permissions asks for "${permission}", which no guard has reviewed`);
    }
  }
  if (optional.length > 0 && (manifest.permissions ?? []).includes('history')) {
    problems.push('extension: history is both required and optional, so the request would never be asked for');
  }

  for (const key of ['externally_connectable', 'web_accessible_resources', 'sandbox']) {
    if (key in manifest) {
      problems.push(`extension: manifest declares "${key}", which widens reach beyond the reviewed surface`);
    }
  }

  if (manifest.background?.type !== 'module') {
    problems.push('extension: the service worker is not declared as a module, so its imports would not load');
  }

  const csp = manifest.content_security_policy?.extension_pages ?? '';
  if (!/\bconnect-src 'none'/.test(csp)) {
    problems.push('extension: the extension pages do not set connect-src \'none\', so a fetch would be allowed');
  }

  /* A content script may only be injected into the vault, and only if the file it names is actually present. */
  const vault = new URL('https://bookmarks.332321.xyz/');
  const names = extensionNames;
  if (names.length === 0) problems.push('extension: no files found');

  const declared = manifest.content_scripts ?? [];
  for (const script of declared) {
    for (const match of script.matches ?? []) {
      let parsed = null;
      try {
        parsed = new URL(match.replaceAll('*', 'x'));
      } catch {
        parsed = null;
      }
      /* The shipped manifest may name the vault and nothing else. A loopback match is how a local page would get
         the bridge — and with it the collected list — so the development copy is built by `scripts/dev-extension.mjs`
         and the exception never reaches this folder. The app owns the root of its origin, so the origin is the
         whole test. */
      const onVault = parsed !== null && parsed.origin === vault.origin;
      if (parsed === null || !onVault) {
        problems.push(`extension: content script matches ${match}, which is not the vault`);
      }
    }
    for (const file of script.js ?? []) {
      if (!names.includes(file)) {
        problems.push(`extension: content script names ${file}, which is not in the extension`);
      }
    }
  }

  /* This host set is deliberately smaller than the page's: the page may talk to its own Worker, the extension
     may talk to nothing. Loopback is not an exception — a local port is still somewhere a URL can be sent, and a
     loopback content-script match would hand a local page the collected list. */
  const extensionHosts = new Set(['bookmarks.332321.xyz']);
  /* A guide inside the parcel names the GitHub release it came from; that is a link a reader follows,
     not a request the extension makes. Only Markdown gets this exception. */
  const extensionDocHosts = new Set(['github.com']);

  /* Calls that would reach the network, whatever they are handed. A literal-URL scan cannot see
     `fetch(\`https://${host}/?u=${url}\`)`, which is the shape exfiltration actually takes. */
  const networkSinks =
    /\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|importScripts|sendNativeMessage|connectNative)\s*\(/;

  for (const name of names) {
    const text = readFileSync(join(extensionDir, name), 'utf8');
    const flat = text.toLowerCase().replace(/\s+/g, ' ');

    for (const match of text.matchAll(urlPattern)) {
      if (match[0].includes('${')) continue;
      let host;
      try {
        host = new URL(match[0]).hostname.toLowerCase();
      } catch {
        problems.push(`extension/${name}: unparseable URL ${match[0]}`);
        continue;
      }
      if (extensionHosts.has(host) || (name.endsWith('.md') && extensionDocHosts.has(host))) continue;
      problems.push(`extension/${name}: external URL ${match[0]}`);
      break;
    }

    if (protocolRelativePattern.test(text)) {
      problems.push(`extension/${name}: protocol-relative URL`);
    }

    if (name.endsWith('.js')) {
      const calls = text.match(networkSinks);
      if (calls) problems.push(`extension/${name}: makes a ${calls[1]} call, and the extension talks to nobody`);
    }

    for (const banned of bannedHosts) {
      if (flat.includes(banned)) problems.push(`extension/${name}: contains "${banned}"`);
    }
  }

  /* A constant is read by shape: the version is a number and the two source tags are quoted strings. */
  const constant = (file, name) => {
    const text = readFileSync(join(root, file), 'utf8');
    const quoted = text.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`));
    if (quoted) return quoted[1];
    const numeric = text.match(new RegExp(`\\b${name}\\s*=\\s*([0-9]+)`));
    return numeric ? numeric[1] : null;
  };

  for (const [file, label] of [
    ['extension/protocol.js', 'extension'],
    ['extension/bridge.js', 'content script'],
    ['public/collector.js', 'page']
  ]) {
    if (constant(file, 'BRIDGE_VERSION') === null) {
      problems.push(`bridge: ${label} declares no BRIDGE_VERSION`);
    }
  }

  /* The version is not the whole contract: the two source tags are how each side recognises the other, and a typo
     in one of them makes every message unmatched with nothing to catch it. */
  const sides = ['extension/protocol.js', 'extension/bridge.js', 'public/collector.js'];
  for (const name of ['BRIDGE_SOURCE', 'PAGE_SOURCE', 'BRIDGE_VERSION']) {
    const values = sides.map((file) => constant(file, name));
    if (values.some((value) => value === null)) {
      problems.push(`bridge: ${name} is missing in ${sides[values.indexOf(null)]}`);
    } else if (new Set(values).size !== 1) {
      problems.push(`bridge: ${name} differs across the three ends (${values.join(' / ')})`);
    }
  }
} catch (error) {
  problems.push(`extension: ${error.message}`);
}


/* 9. The alert rule is the deployment's only notification, so it is checked against the code that
   has to make it fire. A rule that counts an event `src/` no longer writes, or counts a refusal
   that is not a wrong proof, describes nothing while looking configured. The rule is read as data,
   so a missing file fails here rather than passing on an empty scan. */
try {
  const ruleFile = 'alerts/signin-failures.json';
  const rulePath = join(root, ruleFile);

  if (!existsSync(rulePath)) {
    problems.push(`alerts: ${ruleFile} is missing, so a sign-in burst would raise no notification`);
  } else {
    const rule = JSON.parse(readFileSync(rulePath, 'utf8'));
    const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
    const deployed = config.match(/^[ \t]*name[ \t]*=[ \t]*"([^"]+)"/m)?.[1];

    if (rule.worker !== deployed) {
      problems.push(`alerts: the rule watches "${rule.worker}", and wrangler.toml deploys "${deployed}"`);
    }
    if (rule.dataset !== 'logs.workersLogs') {
      problems.push(`alerts: the rule reads ${JSON.stringify(rule.dataset)}, not the Workers Logs dataset the refusals land in`);
    }
    if (rule.metric !== 'count') {
      problems.push(`alerts: the rule measures ${JSON.stringify(rule.metric)}, and a sustained set is a count`);
    }

    /* The names are read from the call sites rather than from a list here, so the rule and the
       Worker cannot be edited apart. The presence floors stop a scan that inspected nothing from
       passing vacuously. */
    const written = new Set();
    const reasons = new Set();
    for (const file of workerFiles) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/logEvent\(\s*'([a-z_]+)'/g)) written.add(match[1]);
      for (const match of source.matchAll(/reason:\s*'([a-z_]+)'/g)) reasons.add(match[1]);
    }
    if (written.size < 5) {
      problems.push(`alerts: ${written.size} event names found in src/, so this scan inspected nothing useful`);
    }
    if (!reasons.has('bad_proof')) {
      problems.push('alerts: no bad_proof reason found in src/, so the rule cannot be checked against the code');
    }

    const events = Array.isArray(rule.events) ? rule.events : [];
    if (events.length === 0) problems.push('alerts: the rule counts no event at all, so nothing can raise it');
    if (!events.includes('signin_failed')) {
      problems.push('alerts: the rule does not count signin_failed, so a run of wrong proofs cannot raise it');
    }
    if (!events.includes('signin_locked')) {
      problems.push('alerts: the rule does not count signin_locked, so a lock or a throttle raises nothing');
    }
    for (const name of events) {
      if (!written.has(name)) problems.push(`alerts: the rule counts "${name}", which src/ never writes`);
    }

    const filters = rule.filters && typeof rule.filters === 'object' ? rule.filters : {};
    for (const [event, filter] of Object.entries(filters)) {
      if (!events.includes(event)) {
        problems.push(`alerts: filters name "${event}", which the rule does not count`);
      }
      const named = Array.isArray(filter?.reason) ? filter.reason : [];
      if (named.length === 0) {
        problems.push(`alerts: the filter for "${event}" names no reason, so it counts every refusal named ${event}`);
      }
      for (const reason of named) {
        if (!reasons.has(reason)) problems.push(`alerts: the rule counts reason "${reason}", which src/ never writes`);
      }
    }

    /* The point of the filter: a slow challenge, an oversize body and an unknown id are not
       guesses, and counting them would make a flaky client look like an attack. */
    const guessing = filters.signin_failed?.reason;
    if (!Array.isArray(guessing) || !guessing.includes('bad_proof')) {
      problems.push(
        'alerts: signin_failed is not narrowed to bad_proof, so a slow challenge or an unknown id would read as guessing'
      );
    } else {
      const extra = guessing.filter((reason) => reason !== 'bad_proof');
      if (extra.length) {
        problems.push(
          `alerts: signin_failed also counts ${extra.join(', ')}, which src/ writes for something other than a wrong proof`
        );
      }
    }

    const { MAX_FAILURES, LOCKOUT_MS } = await import(join(root, 'src/vault.js'));
    if (rule.threshold !== MAX_FAILURES) {
      problems.push(
        `alerts: the rule fires at ${JSON.stringify(rule.threshold)} failures, and ${MAX_FAILURES} wrong proofs ` +
          'from one source is the lock it is meant to report'
      );
    }
    if (!Number.isInteger(rule.window_seconds) || rule.window_seconds * 1000 !== LOCKOUT_MS) {
      problems.push(
        `alerts: the rule counts over ${JSON.stringify(rule.window_seconds)}s, and a source's failures ` +
          `are forgotten after ${LOCKOUT_MS / 1000}s`
      );
    }
    for (const [field, usable] of [
      ['every_seconds', (value) => Number.isInteger(value) && value > 0 && value <= rule.window_seconds],
      ['repeat_seconds', (value) => Number.isInteger(value) && value >= rule.window_seconds]
    ]) {
      if (!usable(rule[field])) problems.push(`alerts: ${field} is ${JSON.stringify(rule[field])}, which this rule cannot use`);
    }

    const groupBy = Array.isArray(rule.group_by) ? rule.group_by : [];
    if (!groupBy.includes('account')) {
      problems.push('alerts: the rule is not grouped by the account digest, so one set would arrive once per source');
    }

    const doc = readFileSync(join(root, 'docs/alerts.md'), 'utf8');
    if (!doc.includes(ruleFile)) {
      problems.push(`alerts: docs/alerts.md does not name ${ruleFile}, so the rule is written down nowhere a reader looks`);
    }
    for (const [event, filter] of Object.entries(filters)) {
      for (const reason of Array.isArray(filter?.reason) ? filter.reason : []) {
        if (!doc.includes(reason)) {
          problems.push(`alerts: docs/alerts.md does not explain the ${reason} filter on ${event}`);
        }
      }
    }
  }
} catch (error) {
  problems.push(`alerts: ${error.message}`);
}


/* 10. The deploy path runs this guard and the test suite. Workers Builds runs `npx wrangler deploy`,
   not `npm run deploy`, so `[build]` is the only place the repository can put its own gates on the
   path that ships bytes: a green pull request is not proof that the merge build ran anything. A
   command that drops either half leaves the other half's checks off the deploy. */
try {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const build = config.split(/^\[build\]\s*$/m)[1]?.split(/^\[/m)[0];

  if (build === undefined) {
    problems.push('deploy: wrangler.toml has no [build] block, so a deploy would run no check');
  } else {
    const declared = build.match(/^\s*command\s*=\s*(?:"([^"]*)"|'([^']*)')/m);
    const command = declared?.[1] ?? declared?.[2] ?? '';
    if (command === '') {
      problems.push('deploy: [build] declares no command, so a deploy would run no check');
    } else {
      /* Read as command steps rather than as a substring: `npm test` has to be a step of its own,
         not a word inside another script's name. */
      const runs = (step) =>
        command.split(/&&|\|\||;|\|/).some((part) => part.trim() === step);
      if (!runs('npm run check')) {
        problems.push(
          `deploy: the build command "${command}" does not run \`npm run check\`, so the deploy ` +
            'would ship what the guard refuses'
        );
      }
      if (!runs('npm test')) {
        problems.push(
          `deploy: the build command "${command}" does not run \`npm test\`, so the deploy ` +
            'would ship what the suite refuses'
        );
      }
    }
  }
} catch (error) {
  problems.push(`deploy: ${error.message}`);
}


/* 11. What the server can learn is written down. The account object and the Registry are the only
   stores this Worker writes, so a key added to either is a fact the service now keeps about a
   person. The README carries one section that names every stored key; a store written without a
   line there is a disclosure that silently went missing. Constants and prefixes are resolved from
   the file that uses them, so `ATTEMPTS_KEY` counts as `attempts` and `SOURCE_PREFIX` as
   `source:`. */
try {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const afterHeading = readme.split(/^## What the server can learn\s*$/m)[1];
  const section = afterHeading === undefined ? null : afterHeading.split(/^## /m)[0];

  if (section === null) {
    problems.push('what the server can learn: README.md has no "## What the server can learn" section');
  } else {
    const stored = new Map();
    const add = (key, file) => {
      if (!stored.has(key)) stored.set(key, file);
    };

    for (const file of ['src/vault.js', 'src/registry.js']) {
      const text = readFileSync(join(root, file), 'utf8');
      const constants = new Map(
        [...text.matchAll(/(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*'([^']*)'/g)].map(
          (match) => [match[1], match[2]]
        )
      );

      for (const match of text.matchAll(/storage\.(?:put|get|delete)\(\s*'([^']+)'/g)) {
        add(match[1], file);
      }
      for (const match of text.matchAll(/storage\.(?:put|get|delete)\(\s*`([^`$]+)\$\{/g)) {
        add(match[1], file);
      }
      for (const match of text.matchAll(/storage\.(?:put|get|delete)\(\s*([A-Z][A-Z0-9_]*)\b/g)) {
        const key = constants.get(match[1]);
        if (key !== undefined) add(key, file);
      }
      for (const match of text.matchAll(/storage\.list\(\{\s*prefix:\s*'([^']+)'/g)) {
        add(match[1], file);
      }
      for (const match of text.matchAll(/storage\.list\(\{\s*prefix:\s*([A-Z][A-Z0-9_]*)\b/g)) {
        const key = constants.get(match[1]);
        if (key !== undefined) add(key, file);
      }
    }

    if (stored.size === 0) {
      problems.push('what the server can learn: no storage keys found under src/, so the scan inspected nothing');
    }
    for (const [key, file] of stored) {
      if (!section.includes(key)) {
        problems.push(`what the server can learn: ${file} stores "${key}", and README.md does not name it`);
      }
    }
  }
} catch (error) {
  problems.push(`what the server can learn: ${error.message}`);
}


/* 6b. The local mode is a way to start one process, not a deploy setting. A server that admits
   an account without a code has to be one this machine started; publishing it would open signup
   on the hosted service. The script is the only place the flag is allowed to live. */
try {
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  if (/^\s*LOCAL\s*=/m.test(config)) {
    problems.push('local mode: wrangler.toml must not declare LOCAL; `npm run local` passes it for one process');
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (!String(pkg.scripts?.local ?? '').includes('LOCAL:true')) {
    problems.push('local mode: package.json has no "local" script passing LOCAL:true');
  }
} catch (error) {
  problems.push(`local mode: ${error.message}`);
}

if (problems.length) {
  console.error('check failed:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `check passed: ${assets.length} assets, ${htmlAssets.length} HTML and ${workerFiles.length} Worker ` +
    `files with no unlisted or inline script, no third-party references, no overclaiming copy, ` +
    `1296 words, request limits match wrangler.toml`
);
