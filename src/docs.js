/**
 * The guide, served from the app's own origin.
 *
 * A separate docs host would buy nothing: the pages carry no request, no account and no state, and this origin already
 * has the certificate, the headers and the CSP that a hand-written page needs. Every page is one object in this file and
 * one template, so a page cannot grow a second layout or a stray script; the whole guide is plain HTML and one style
 * sheet under `/docs/docs.css`.
 *
 * The app itself is `noindex`; the guide is not. It is the part of this server that may be found by someone who has not
 * been given the address.
 */

/**
 * The extension build this server names.
 *
 * The parcel is published as a GitHub release, and GitHub serves the bytes; this origin serves no zip and the
 * repository carries none. The page names the version, the size and the digest so a download can be checked, and
 * `scripts/package-extension.mjs` prints those values from the build a release must attach.
 */
const EXTENSION_REPO = 'Aravinth-Earth/bookmarks';
const EXTENSION_VERSION = '0.2.15';
const EXTENSION_TAG = `extension-v${EXTENSION_VERSION}`;
const EXTENSION_FILE = `bookmarks-extension-${EXTENSION_VERSION}.zip`;
const FIREFOX_FILE = `bookmarks-extension-firefox-${EXTENSION_VERSION}.zip`;

export const EXTENSION_RELEASE = {
  version: EXTENSION_VERSION,
  date: '2026-11-30',
  file: EXTENSION_FILE,
  bytes: 87230,
  sha256: 'e65b33fab11b0a86ebf8fd699dcde38ba83c984ea78387b41b0fea5673ce66fc',
  tag: EXTENSION_TAG,
  page: `https://github.com/${EXTENSION_REPO}/releases/tag/${EXTENSION_TAG}`,
  download: `https://github.com/${EXTENSION_REPO}/releases/download/${EXTENSION_TAG}/${EXTENSION_FILE}`
};

/* The same source files with the Firefox manifest; it shares the release tag and the version. */
export const FIREFOX_RELEASE = {
  version: EXTENSION_VERSION,
  file: FIREFOX_FILE,
  download: `https://github.com/${EXTENSION_REPO}/releases/download/${EXTENSION_TAG}/${FIREFOX_FILE}`
};

/** A short, visible aside inside an article: the thing a reader should not miss before the detail. */
const callout = (html) => `<div class="callout"><p>${html}</p></div>`;

/** A literal example, kept as preformatted text so a URL or a line of JSON cannot be mistaken for prose. */
const example = (text) => `<pre tabindex="0" role="region" aria-label="Example">` +
  `<code>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</code></pre>`;

/** A cross-link to another guide page, written as a sentence rather than a bare URL. */
const read = (slug, label) => `<a href="/docs/${slug}">${label}</a>`;

export const DOCS_PAGES = [
  {
    slug: 'overview',
    title: 'What is what',
    lede: 'Two pieces: the app you open at this address, and an optional extension that watches what you visit. They do different jobs, and most confusion comes from mixing them.',
    sections: [
      {
        heading: 'The app: the list you keep',
        body: [
          'Open <a href="/">bookmarks.332321.xyz</a> and you are in the app. Everything here is manual and deliberate: <strong>add</strong> an address, <strong>edit</strong> its name, <strong>click</strong> a row to open it, <strong>delete</strong> it. A click raises that bookmark’s count.',
          'The list is sealed in this browser with your phrase. Hosted sync is currently in private testing with invited people; when it is on, the server holds a sealed copy it cannot read.',
          '<em>Works without the extension.</em>',
          '<img src="/docs/img/app-list.png" alt="The bookmark list: a toolbar, and a row per bookmark with its name, address, uses and actions." />'
        ]
      },
      {
        heading: 'The extension: what you visited, before you decide',
        body: [
          'The extension is a second, separate install. It keeps a <strong>collected</strong> list on this device of the addresses you open, with how often. It never writes to your vault by itself; you add a collected row to the vault, or you ignore it. The current build and the install steps for Chromium-based browsers and Firefox are on the <a href="/docs/releases">Releases page</a>.',
          'It also does the counting for addresses you open anywhere in the browser — a bookmark opened from the address bar, a page you reload — so the vault’s counts reflect real use, not only clicks inside this app.',
          '<em>Optional. Without it the app still works; you simply type every address yourself and only clicks inside the app count.</em>'
        ]
      },
      {
        heading: 'Which piece does what',
        body: [
          '<table><thead><tr><th>feature</th><th>app</th><th>extension</th></tr></thead><tbody>' +
            '<tr><td>add, edit, delete a bookmark</td><td>yes</td><td>—</td></tr>' +
            '<tr><td>count a click on a row</td><td>yes</td><td>—</td></tr>' +
            '<tr><td>count a page opened anywhere in the browser</td><td>—</td><td>yes</td></tr>' +
            '<tr><td>collected list of visited addresses</td><td>—</td><td>yes</td></tr>' +
            '<tr><td>rules: per-site counting, exclusions, pause</td><td>shows and edits them</td><td>obeys them</td></tr>' +
            '<tr><td>import / export / backup</td><td>yes</td><td>—</td></tr>' +
            '<tr><td>sync</td><td>yes</td><td>—</td></tr>' +
            '</tbody></table>',
          'Rules are written in the app (so you can see them with the list) and pushed to the extension, which is the piece that counts. If the extension is not installed, the rules are visible but nothing is being collected to apply them to.'
        ]
      },
      {
        heading: 'Where each thing lives',
        body: [
          '<table><thead><tr><th>thing</th><th>lives on</th></tr></thead><tbody>' +
            '<tr><td>bookmarks, counts, preferences</td><td>the sealed vault in this browser; a sealed copy on the server when sync is on</td></tr>' +
            '<tr><td>icons</td><td>this device only</td></tr>' +
            '<tr><td>collected addresses</td><td>this device only, held by the extension</td></tr>' +
            '<tr><td>activity log</td><td>this device only</td></tr>' +
            '<tr><td>rules</td><td>the vault (they follow you to another device)</td></tr>' +
            '<tr><td>the view (pills or list)</td><td>this device only</td></tr>' +
            '</tbody></table>'
        ]
      },
      {
        heading: 'Which page to read',
        body: [
          callout(`New here? Start with ${read('start', 'Getting started')}. It takes five minutes and needs nothing optional.`),
          `<ul><li>${read('start', 'Getting started')} — make a vault, add a bookmark, learn what a use is.</li><li>${read('sync', 'Sync')} — one sealed copy, several devices.</li><li>${read('collected', 'The extension')} and ${read('rules', 'Rules')} — optional browser collection and how it decides what counts.</li><li>${read('faq', 'Questions')} — the short answers, including why a count sometimes does not move.</li></ul>`
        ]
      }
    ]
  },
  {
    slug: 'start',
    title: 'Getting started',
    lede: 'A vault is a list of bookmarks, sealed in this browser with a phrase that only you have.',
    sections: [
      {
        heading: 'Make one',
        body: [
          'Open <a href="/">bookmarks.332321.xyz</a> on a device with no vault and press <strong>Create a vault</strong>.',
          'Twenty words from the EFF long list are generated for you. Write them down before you press Create — there is no recovery, and the server cannot open the vault for you. The vault is stretched with Argon2id and its sign-in proof uses a post-quantum key.',
          'The vault stays on this device. Nothing is sent anywhere until you turn sync on.'
        ]
      },
      {
        heading: 'Add a bookmark',
        body: [
          'Press <strong>Add</strong>, type an address, and press <strong>Add</strong> in the row. A name is optional; the site’s own title is offered when it can be read.',
          '<strong>Starts at</strong> is for a count that already exists — a browser history, an old app, a paper list. The bookmark begins at that number, and every open or click raises it from there.'
        ]
      },
      {
        heading: 'Lock it',
        body: [
          '<strong>Lock</strong> forgets the key on this device until the phrase is entered again. The list stays; the key does not.',
          '“Stay unlocked on this device” keeps the key in this browser for a month. A copied browser profile can use it, so leave it off on a shared machine.'
        ]
      },
      {
        heading: 'Open one and watch the count',
        body: [
          callout('A left click and a right click on a row both open the address and both raise its count by one. You do not need to do anything else.'),
          'The number on the row is <strong>uses</strong>, not just clicks in this app. Open the bookmark’s own sheet to see how much was counted here and how much on other devices. If the optional extension is installed, browser visits arrive in the same total.',
          example('https://example.com   →  1 use after the first open\n                       →  2 uses after the next open')
        ]
      },
      {
        heading: 'A first five minutes',
        body: [
          '<ol><li>Create a vault and write down the twenty words.</li><li>Add one address you use every day — for example <code>https://example.com</code>.</li><li>Open it twice, once with a left click and once with a right click. The row should read <code>2</code>.</li><li>Open the row’s sheet and read the two lines describing where those uses were counted.</li><li>Press <strong>Lock</strong>, then unlock with the phrase to prove you can get back in.</li></ol>',
          callout('Nothing in those five minutes needs sync or the extension. Both are optional and are covered separately below.')
        ]
      },
      {
        heading: 'Where to go next',
        body: [
          `Keep the list on one device: you are done. Want a sealed copy on another device? Read ${read('sync', 'Sync')}. Want the browser to tell you what you visited? Read ${read('collected', 'The extension')}. Want to know exactly what the service stores? Read <a href="/legal/privacy">Privacy</a>.`
        ]
      }
    ]
  },
  {
    slug: 'collected',
    title: 'The extension',
    lede: 'A separate install, available from the Releases page (attached to a GitHub release), that keeps a local list of the addresses you open and counts visits to the bookmarks you already have. Nothing leaves the device, and nothing enters the vault by itself.',
    sections: [
      {
        heading: 'What it does, part by part',
        image: '/docs/img/collected.png',
        imageAlt: 'Collected on this device: rows with Add and a ⋯ menu, above the hint that nothing is in the vault until you add it.',
        body: [
          '<table><thead><tr><th>part</th><th>what it does</th><th>where you see it</th></tr></thead><tbody>' +
            '<tr><td>visit counting</td><td>counts one finished page load as one visit, for addresses it is allowed to keep</td><td>the collected list, and the bookmark’s own count</td></tr>' +
            '<tr><td>the collected list</td><td>one row per address with its visits, kept on this device</td><td>Collected on this device, under the list</td></tr>' +
            '<tr><td>row menu ⋯</td><td>add to the vault, stop collecting the site or host, remove the row</td><td>each collected row</td></tr>' +
            '<tr><td>rules it obeys</td><td>per-site counting (host, site, section, page) and never-collected sites, paths</td><td>Rules, under the collected list</td></tr>' +
            '<tr><td>pause</td><td>no new visits for 15 minutes, an hour, or a day; ends by itself</td><td>Settings → Collected links</td></tr>' +
            '<tr><td>honesty rules</td><td>no search terms, no form fields, no credentials, no page contents; the address only</td><td>—</td></tr>' +
            '</tbody></table>'
        ]
      },
      {
        heading: 'What it asks for',
        body: [
          'On install it asks for the addresses of the pages you open. That permission is the whole of its reading: no page content, no forms, no keystrokes, no clipboard.',
          'Browsing history is <strong>not</strong> asked for at install. “Bring in this profile’s browsing history” asks for it later, once, from the extension’s own page, and only when you press it.'
        ]
      },
      {
        heading: 'How a visit becomes a count',
        body: [
          'A finished page load is one visit. A reload is another; a second tab is another. A wrapper that reports the same load twice is one visit.',
          'Visits for an address you have bookmarked are mirrored into that bookmark’s count, once per device, so twelve visits in the browser and three clicks in the app are fifteen uses — not double.',
          'The vault’s own address is never collected. The app is a page you reload constantly, and counting that was noise.',
          example('bookmark:  https://x.com/\nvisit:     https://x.com/someone/status/123\nrule:      one row per profile\nrow:       https://x.com/someone/\n\nThe row and the bookmark are different addresses, so this visit does not raise the root bookmark. Add the row, or make the bookmark match the row you want counted.')
        ]
      },
      {
        heading: 'Why a visit did not count',
        body: [
          '<table><thead><tr><th>what you saw</th><th>what to check</th></tr></thead><tbody>' +
            '<tr><td>No collected section at all</td><td>Is the extension installed in this browser profile? The list is per profile and is never synced.</td></tr>' +
            '<tr><td>“Collection is off”</td><td>Turn collection on under Settings → Collected links in the vault.</td></tr>' +
            '<tr><td>“Paused until …”</td><td>The pause ends by itself; a visit during it is not counted.</td></tr>' +
            '<tr><td>The site is excluded</td><td>Check the rules and exclusions for that host or path.</td></tr>' +
            '<tr><td>The row exists but the bookmark did not move</td><td>The recorded row and the bookmark’s address must match. See the example above.</td></tr>' +
            '<tr><td>A right-click open in another profile</td><td>That profile needs its own unlocked vault with sync on. Collected addresses do not cross profiles.</td></tr>' +
            '</tbody></table>',
          callout('A right click on a row in this app does count, even with no extension. The cases above are about browser visits and the separate collected list.')
        ]
      }
    ]
  },
  {
    slug: 'rules',
    title: 'Rules',
    lede: 'A rule says how one site is counted, or that it is never collected. Rules live with the vault and are obeyed by the extension.',
    sections: [
      {
        heading: 'The four ways to count a site',
        image: '/docs/img/rules.png',
        imageAlt: 'The Rules section in the list, with the three default rules marked Default.',
        body: [
          '<table><thead><tr><th>level</th><th>one row per</th><th>for</th></tr></thead><tbody>' +
            '<tr><td>hostname</td><td>one row per hostname, every path and query folded in</td><td>a video site, where every page is the same place</td></tr>' +
            '<tr><td>whole site</td><td>one row for the site and its subdomains</td><td>a site you read, not a place you visit pages on</td></tr>' +
            '<tr><td>section</td><td>one row per profile or repository (two path parts where the site is a code host)</td><td>github, forums, social profiles</td></tr>' +
            '<tr><td>every page</td><td>one row per address</td><td>research, where the exact page matters</td></tr>' +
            '</tbody></table>'
        ]
      },
      {
        heading: 'Stop collecting, and what happens to what you have',
        body: [
          'An exclusion stops a site, a hostname or one path. A path rule covers that path and everything under it — `/orders` covers `/orders/42`, and a trailing slash is not part of the rule. When you make it, the app asks what to do with what is already counted: <strong>keep</strong> it (the rows stay in the collected list, and nothing new is added) or <strong>delete</strong> it (the rows go with the rule).',
          'Bookmarks in the vault are never touched by a rule; they are only affected if you delete them yourself.'
        ]
      },
      {
        heading: 'Changing a rule',
        body: [
          'Changing a site to fewer rows <strong>adds</strong> the visits of the rows it covers into the one row, and removes the old rows — deliberately: the count survives, the detail does not. Changing back cannot split a path that was never kept.',
          'The dialog says how many collected addresses and bookmarks a rule touches before it is saved.'
        ]
      }
    ]
  },
  {
    slug: 'sync',
    title: 'Sync',
    lede: 'Sync keeps one sealed copy on the server so a second device can open the same vault with the same phrase.',
    sections: [
      {
        heading: 'What the server can read',
        body: [
          'The sealed copy — a list of bookmarks, encrypted with your phrase. Not the addresses, not the names, not the counts.',
          'It also holds an account record: dates, plan, a size, and the list of signed-in places. The operator page shows those, and nothing else.'
        ]
      },
      {
        heading: 'What is not synced',
        body: [
          'The icons, the activity log, the collected links and your view (pills or list) stay on the device that made them. They are not in the sealed copy.',
          'A vault that is not synced still has a size; the server simply has no copy to measure.'
        ]
      },
      {
        heading: 'Before you turn it on',
        body: [
          callout('Hosted sync is in private testing and is not available to everyone. Invited accounts need the twenty words: a device that only remembers its key can sign in, but creating the account for the first time needs the phrase once.'),
          '<ol><li>Open the vault and enter Settings → Sync.</li><li>Turn sync on. Creation asks for an invite code in this sheet; a code opens one account and is spent doing it.</li><li>The first run pushes this device’s vault. A device that already has one merges what the server holds.</li></ol>',
          'If the server cannot be reached — offline, or the sign-in limiter refusing — the device stays local and says so. It does not open an empty list without an explanation.'
        ]
      },
      {
        heading: 'What happens on each device',
        body: [
          '<ul><li>Each device counts its own opens in its own slot. A merge adds the slots; it does not keep only the larger total.</li><li>Syncing the same copy twice raises nothing. A bookmark’s sheet shows the split between “here” and “elsewhere”.</li><li>Sessions last 30 days. If one expires, the app signs in again when it can; if it cannot, it says so rather than counting in silence.</li><li>Nothing on the server becomes read-only because time passed. The size limit is space, not a trial period.</li></ul>',
          `For the exact fields the account record holds, read <a href="/legal/privacy">Privacy</a>.`
        ]
      },
      {
        heading: 'Turning it off',
        body: [
          'Settings → Sync → <strong>Sync: on</strong> turns it off. The local vault keeps working, and the server copy is deleted when you choose <strong>Delete account</strong>.',
          'Deleting needs the phrase as well as a session. A deleted account leaves a short dated marker so a device that still has the phrase is told what happened instead of quietly creating a new account.'
        ]
      }
    ]
  },
  {
    slug: 'releases',
    title: 'Releases',
    lede: 'Where the extension comes from and how to put it in a desktop browser: one install path for Chromium-based browsers (Chrome, Brave, Edge) and one for Firefox 115 or newer. The current build and its checksums are below.',
    sections: [
      {
        heading: 'The current build',
        body: [
          '<table><thead><tr><th>build</th><th>value</th></tr></thead><tbody>' +
            `<tr><td>version</td><td><code>${EXTENSION_RELEASE.version}</code></td></tr>` +
            `<tr><td>built</td><td>${EXTENSION_RELEASE.date}</td></tr>` +
            `<tr><td>download size</td><td>${EXTENSION_RELEASE.bytes.toLocaleString('en-US')} bytes</td></tr>` +
            `<tr><td>SHA-256</td><td><code class="digest">${EXTENSION_RELEASE.sha256}</code></td></tr>` +
            '</tbody></table>',
          `<a class="button" href="${EXTENSION_RELEASE.download}" rel="noopener">Download ${EXTENSION_RELEASE.file}</a>`,
          'The file is attached to the GitHub release, and GitHub serves the bytes. This page names the version, the size and the digest above so the download can be checked. Opening it does not install anything: it is the folder, zipped.',
          `The same release carries <a href="${FIREFOX_RELEASE.download}" rel="noopener">${FIREFOX_RELEASE.file}</a>, the same files with the Firefox manifest, with a <code>.sha256</code> file beside it. A phone browser takes neither parcel, and the vault works without the extension.`
        ]
      },
      {
        heading: 'Install in Chromium-based desktop browsers',
        body: [
          'Works in Chrome, Brave and Edge on desktop (Chromium 116 or newer).',
          '<ol>' +
            '<li>Download the zip above and unzip it into a folder you will keep. The folder <em>is</em> the install: move or delete it and the extension stops working.</li>' +
            '<li>Open <code>brave://extensions</code> (or <code>chrome://extensions</code>, or <code>edge://extensions</code>).</li>' +
            '<li>Turn on <strong>Developer mode</strong>, top right.</li>' +
            '<li>Press <strong>Load unpacked</strong> and pick the unzipped folder.</li>' +
            '</ol>',
          'A new build replaces the files in that same folder, and the browser asks you to reload the extension once. Nothing else changes: the collected list and the rules stay where they were.'
        ]
      },
      {
        heading: 'Install in Firefox desktop',
        body: [
          'Works in Firefox desktop 115 or newer, including the extended support release. The signed add-on is not yet published on addons.mozilla.org; until it is, the Firefox parcel above loads as a temporary add-on.',
          '<ol>' +
            '<li>Download the Firefox parcel above and unzip it into a folder you will keep.</li>' +
            '<li>Open <code>about:debugging#/runtime/this-firefox</code> and press <strong>Load Temporary Add-on…</strong>.</li>' +
            '<li>Pick <code>manifest.json</code> inside the unzipped folder.</li>' +
            '<li>Open <code>about:addons</code>, select <strong>Bookmarks — collected links</strong> → <strong>Permissions</strong>, and allow access to <code>https://bookmarks.332321.xyz</code>. The bridge does not run until this is allowed, and the vault cannot see the collected list without it.</li>' +
            '</ol>',
          'Firefox removes temporary add-ons when it restarts; repeat steps 2 to 4 to try it again. Once the signed add-on is published on addons.mozilla.org, install it from there and allow the same permission; it updates through Firefox.'
        ]
      },
      {
        heading: 'Checking the file',
        body: [
          'A download is a file from the internet, and this page is where it is named. Compare what arrived with the digest above; each zip in the release has a <code>.sha256</code> file beside it:',
          `<pre><code>sha256sum bookmarks-extension-${EXTENSION_RELEASE.version}.zip bookmarks-extension-firefox-${EXTENSION_RELEASE.version}.zip</code></pre>`,
          'The same value, forty-eight hex pairs, means the bytes are the ones shipped. A different one means the file is not this build, whatever it is called.'
        ]
      },
      {
        heading: 'What changed in this build',
        body: [
          'The history import works again: the extension’s own import page is trusted to ask the worker, and the history permission is handed back as soon as the one read finishes. The shipped bridge is injected only on the vault origin, so a page on a local port can no longer ask for the collected list. The toolbar icon opens the vault, the list is stored past the browser’s 10 MB default, and the manifest description is inside the store’s limit. The collected list and the rules are unchanged.'
        ]
      },
      {
        heading: 'Why there is no store listing',
        body: [
          'A listing asks for a publisher account and a review, and it puts the extension in front of people who were not invited to a small test. Until then the build is attached to a GitHub release, and this page names the exact one: the version, the size and the SHA-256 above. Download it from that release, then compare the digest — a different value means the file is not this build, whatever it is called.'
        ]
      }
    ]
  },
  {
    slug: 'local',
    title: 'Run it on this machine',
    lede: 'Every browser profile on one computer can share one vault, with the app and its sync server both running on that computer. Nothing is sent anywhere.',
    sections: [
      {
        heading: 'What you are running',
        body: [
          'The app is a page and a Worker. Self-hosting puts both on your machine: open <code>http://127.0.0.1:8787/</code> and the page, the API and the sealed copy all live there. Your phrase still derives the key in the browser; the local server holds a sealed blob it cannot read.',
          'It is a second, separate home for a vault. The copy at <a href="https://bookmarks.332321.xyz/">bookmarks.332321.xyz</a> is not involved, and nothing syncs between the two.'
        ]
      },
      {
        heading: 'Start it',
        body: [
          'Node 20 or newer, then:',
          '<pre><code>git clone https://github.com/Aravinth-Earth/bookmarks.git\ncd bookmarks\nnpm ci\nnpm run local</code></pre>',
          'The last command prints <code>http://127.0.0.1:8787/</code>. The server runs the project’s guard and test suite before it answers, so the first start takes about a minute. Open <strong>127.0.0.1</strong>, not <code>localhost</code>: they are different origins, and the local extension is built for the first.',
          'The server keeps its state in <code>.wrangler/local-state</code>. That folder is the server’s only store — back it up like any other file you would miss.'
        ]
      },
      {
        heading: 'The first vault',
        body: [
          'Open the URL and choose <strong>Create a vault</strong>. On a server started with <code>npm run local</code>, sync is already on and no invite code is asked: the server is yours and it is on your disk.',
          'The phrase is shown once and is not stored anywhere. Write it down before the last step.'
        ]
      },
      {
        heading: 'A second browser profile',
        body: [
          'Install nothing. Open <code>http://127.0.0.1:8787/</code> in the other profile, choose <strong>I have a phrase</strong>, and enter the same words. The app asks the local server whether that account exists and offers to load its copy.',
          'That is the whole of it. Every profile keeps its own copy on the device and reconciles through the local server; counts merge per device, exactly as they do with two devices on the hosted service.'
        ]
      },
      {
        heading: 'Bring an existing vault over',
        body: [
          'A vault created at <a href="https://bookmarks.332321.xyz/">bookmarks.332321.xyz</a> cannot be opened at <code>127.0.0.1</code>: browser storage belongs to one origin. Move it with a file:',
          '<ol>' +
            '<li>On the hosted app: <strong>Settings → Advanced → Sealed backup</strong>. The download is encrypted with your phrase.</li>' +
            '<li>On the local app: <strong>Restore a sealed backup</strong>, then enter the same phrase.</li>' +
            '<li>Sync is already on in the restored copy, so the local server receives it on the next reconcile.</li>' +
            '</ol>',
          'A plain JSON export also works — create a vault locally, then <strong>Settings → Import</strong> — but that file is readable by anyone who opens it. The sealed backup is the one to use.'
        ]
      },
      {
        heading: 'The extension, locally',
        body: [
          'The shipped extension bridges the hosted origin only. For a local server, build the development copy:',
          '<pre><code>npm run extension:dev</code></pre>',
          'That writes <code>dist/extension-dev</code> with one extra match, <code>http://127.0.0.1/*</code>. Load that folder unpacked (Developer mode → Load unpacked) and the toolbar opens the local vault. Remove the hosted copy from the same profile first: two unpacked copies are two extensions, and both would count visits.',
          'It is the same collector as the hosted one: the list stays on the device, and nothing reaches the vault until you add a row.'
        ]
      },
      {
        heading: 'Keeping it honest',
        body: [
          'The server answers on loopback only. Binding it to <code>0.0.0.0</code> would put an HTTP server on your network, and the app’s cryptography needs a secure context — a bare LAN address is not one. For one machine, nothing else is needed.',
          'Changing the port or the host makes a different origin, and a different vault. Pick one and keep it.',
          'Deleting <code>.wrangler/local-state</code> deletes the server’s copy. The copies on your devices are still there: the next sync from any profile recreates the account and uploads that profile’s copy.',
          'Stopping the server does not stop the app: every profile still opens its own copy, and sync catches up when the server is back.'
        ]
      }
    ]
  },
  {
    slug: 'faq',
    title: 'Questions',
    lede: 'The short answers.',
    sections: [
      {
        heading: 'I lost my phrase',
        body: ['The vault cannot be opened. There is no recovery — not by this server, not by the person running it. A backup file has the same key, so it needs the same phrase.']
      },
      {
        heading: 'The size is close to the cap',
        body: ['The cap counts the sealed copy. Icons, the activity log and the collected list are not in it. <em>Settings → Vault</em> names the size, and the percentage of the cap when sync is on. If you need more room, ask the operator to raise this vault\'s cloud limit.']
      },
      {
        heading: 'Two vaults on one browser',
        body: ['One browser holds one vault. A second vault needs a second browser profile or a second device; creating one over an existing vault is refused before the phrase is used.']
      },
      {
        heading: 'My count went up without a click',
        body: ['With the extension installed, a page opened in any tab is a visit. The vault counts its own address too, unless you stop collecting it with a rule.']
      },
      {
        heading: 'I right-clicked and the count did not move',
        body: [`A right click on a row in this app counts, just like a left click. If you used the browser's context menu to open a saved bookmark elsewhere, read ${read('collected', 'Why a visit did not count')} — the extension's list is local to that browser profile.`]
      },
      {
        heading: 'What usage data do you collect?',
        body: [
          'Only if you choose to share it. The basic report contains a random installation id (hashed on the server), app version, vault format, word count, a bookmark count range, sync on/off, platform class, last-active day and a country code. The detailed choice adds the exact bookmark count. No URL, bookmark name, phrase, account id, raw user agent or device fingerprint is sent.'
        ]
      },
      {
        heading: 'Can I opt out of usage data?',
        body: [
          'Yes. Choose “Keep private” when the question appears, or open Settings → Usage data at any time. Opting out stops future reports and removes the hashed installation row; it does not affect the vault, sync or any feature.'
        ]
      },
      {
        heading: 'Does anything expire?',
        body: ['The vault and its counts do not. A remembered key lasts 30 days and then asks for the phrase again; a sign-in also lasts 30 days and is renewed by signing in again. Collected addresses age out under the retention rules you choose. None of these delete a bookmark.']
      },
      {
        heading: 'What happens if the service shuts down?',
        body: ['The local vault keeps working offline, and an export you made yourself opens with the phrase on any device. The hosted copy goes away with the service; the list does not live there exclusively.']
      },
      {
        heading: 'Who can see my bookmarks?',
        body: [`Only someone with the phrase can open the vault. The server holds ciphertext and a small account record; it cannot read an address, a name or a count. The exact boundaries are in <a href="/legal/privacy">Privacy</a> and the rules are in <a href="/legal/terms">Terms</a>.`]
      }
    ]
  }
];

const slugOf = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/* The guide is grouped by what a reader is trying to do, not by the order the pages were written. Every page belongs
   to one group; a new page without a group is a mistake the tests catch. */
export const DOC_GROUPS = Object.freeze([
  { title: 'Start here', slugs: ['overview', 'start'] },
  { title: 'Using the vault', slugs: ['sync', 'faq'] },
  { title: 'On your own machine', slugs: ['local'] },
  { title: 'The optional extension', slugs: ['collected', 'rules', 'releases'] }
]);

/* The sidebar is the whole guide, not just the page: every page with its sections, so a reader can move sideways
   without going back to an index. It is also the search: one field that filters these links. */
/* The words behind a heading, so the contents filter can find a section by what it says and not only by its title.
   This is a haystack, not a summary: the guide says "pause" four hundred characters into a table, and a short excerpt
   made the search answer "nothing matches" for a word on the page it was opened on. */
const excerptOf = (section) =>
  section.body
    .join(' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/"/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1800)
    .toLowerCase();

function sidebarHtml(current) {
  const groups = DOC_GROUPS.map((group) => {
    const pages = group.slugs
      .map((slug) => DOCS_PAGES.find((page) => page.slug === slug))
      .filter(Boolean);
    return `<div class="group-set">
      <h3 class="group-title">${group.title}</h3>
      ${pages
        .map(
          (page) => `<div class="group${page.slug === current ? ' is-current' : ''}">
        <a class="page" href="/docs/${page.slug}">${page.title}</a>
        <ul>${page.sections
          .map(
            (section) =>
              `<li><a href="/docs/${page.slug}#${slugOf(section.heading)}" data-search="${excerptOf(section)}">${section.heading}</a></li>`
          )
          .join('')}</ul>
      </div>`
        )
        .join('')}
    </div>`;
  }).join('');

  return `<aside class="side">
  <details class="contents">
    <summary>Guide contents</summary>
    <label class="search">
      <span class="visually-hidden">Search the guide</span>
      <input id="docs-search" type="search" placeholder="Search the guide" autocomplete="off" spellcheck="false" />
    </label>
    <nav aria-label="Guide contents">${groups}</nav>
    <div class="none" role="status" hidden>
      <span class="none-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" focusable="false"><path d="M10.5 4a6.5 6.5 0 0 1 5.1 10.5l4.2 4.2-1.4 1.4-4.2-4.2A6.5 6.5 0 1 1 10.5 4Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z"/></svg>
      </span>
      <strong>Nothing matches that word</strong>
      <span>Try a shorter or different word, or clear the search to see the whole guide.</span>
      <button class="none-clear" type="button">Clear search</button>
    </div>
  </details>
</aside>`;
}

/** The right-hand index of the page being read: where you are in this article, not a second navigation. */
function tocHtml(page) {
  return `<aside class="toc" aria-label="On this page">
  <p class="toc-title">On this page</p>
  <ol>${page.sections
    .map((section) => `<li><a href="#${slugOf(section.heading)}">${section.heading}</a></li>`)
    .join('')}</ol>
</aside>`;
}

function crumbsHtml(page) {
  return `<nav class="crumbs" aria-label="Breadcrumb"><a href="/docs">Guide</a><span aria-hidden="true">/</span><span aria-current="page">${page.title}</span></nav>`;
}

function sectionHtml(section) {
  const id = slugOf(section.heading);
  const image = section.image
    ? `<img src="${section.image}" alt="${section.imageAlt}" loading="lazy" decoding="async" />`
    : '';
  return `<section id="${id}"><h2>${section.heading}</h2>${image}${section.body
    .map((part) => {
      /* A table is not a sentence: wrapping one in <p> is invalid, and the parser closes the paragraph before it, which
         put the table outside the article's text column on a phone. It also gets its own sideways scroller, because a
         three-column table cannot fit 272 px. */
      const html = part
        .replace(/<table>/g, '<div class="table-wrap"><table>')
        .replace(/<\/table>/g, '</table></div>');
      /* A list or a preformatted block is not a sentence either, for the same reason a table is not. */
      return /^<(?:img|table|ol|ul|pre)\b/.test(part) ? html : `<p>${html}</p>`;
    })
    .join('')}</section>`;
}

function pageHtml(page, index) {
  const before = DOCS_PAGES[index - 1];
  const after = DOCS_PAGES[index + 1];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${page.title} · Bookmarks guide</title>
<meta name="description" content="${page.lede.replace(/"/g, '&quot;')}" />
<link rel="canonical" href="https://bookmarks.332321.xyz/docs/${page.slug}" />
<link rel="stylesheet" href="/docs/docs.css" />
</head>
<body>
<header class="bar">
  <a class="brand" href="/">Bookmarks</a>
  <a class="app-link" href="/">Open the vault</a>
</header>
<div class="shell">
  ${sidebarHtml(page.slug)}
  <main id="top">
    ${crumbsHtml(page)}
    <p class="kicker">Guide</p>
    <h1>${page.title}</h1>
    <p class="lede">${page.lede}</p>
    ${page.sections.map(sectionHtml).join('')}
    <nav class="pager" aria-label="Pages">${before ? `<a href="/docs/${before.slug}">← ${before.title}</a>` : '<span></span>'}${
      after ? `<a href="/docs/${after.slug}">${after.title} →</a>` : '<span></span>'
    }</nav>
  </main>
  ${tocHtml(page)}
</div>
<script src="/e.js" defer></script>
<script src="/docs/docs.js" type="module"></script>
<footer>
  <p>This guide describes the vault at <a href="https://bookmarks.332321.xyz/">bookmarks.332321.xyz</a>. The phrase is the only key; there is no recovery.</p>
  <p><a href="/legal/privacy">Privacy</a> · <a href="/legal/terms">Terms</a> · <a href="/about">About</a></p>
</footer>
</body>
</html>`;
}

function indexHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Bookmarks guide</title>
<meta name="description" content="How the sealed bookmark vault works: creating it, collected links, rules, sync and the questions people ask." />
<link rel="canonical" href="https://bookmarks.332321.xyz/docs" />
<link rel="stylesheet" href="/docs/docs.css" />
</head>
<body>
<header class="bar">
  <a class="brand" href="/">Bookmarks</a>
  <a class="app-link" href="/">Open the vault</a>
</header>
<div class="shell">
  ${sidebarHtml('')}
  <main id="top">
    <p class="kicker">Guide</p>
    <h1>One vault, sealed in this browser</h1>
    <p class="lede">A bookmark list that the server cannot read, a collected list that never leaves the device, and the rules that decide what counts.</p>
    <ul class="cards">
      ${DOCS_PAGES.map(
        (page) => `<li><a href="/docs/${page.slug}"><strong>${page.title}</strong><span>${page.lede}</span><em>${page.sections
          .map((section) => section.heading)
          .join(' · ')}</em></a></li>`
      ).join('')}
    </ul>
  </main>
</div>
<script src="/e.js" defer></script>
<script src="/docs/docs.js" type="module"></script>
<footer>
  <p>This guide describes the vault at <a href="https://bookmarks.332321.xyz/">bookmarks.332321.xyz</a>. The phrase is the only key; there is no recovery.</p>
  <p><a href="/legal/privacy">Privacy</a> · <a href="/legal/terms">Terms</a> · <a href="/about">About</a></p>
</footer>
</body>
</html>`;
}

/** The page for a path under /docs, or null when the path names nothing. */
export function docsPage(pathname) {
  const slug = pathname.replace(/^\/docs\/?/, '').replace(/\/$/, '');
  if (slug === '') return { html: indexHtml(), canonical: '/docs' };
  const index = DOCS_PAGES.findIndex((page) => page.slug === slug);
  if (index === -1) return null;
  return { html: pageHtml(DOCS_PAGES[index], index), canonical: `/docs/${slug}` };
}
