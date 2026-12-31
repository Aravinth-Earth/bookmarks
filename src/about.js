/**
 * The product introduction, served from the app's own origin.
 *
 * This is a story for someone who has never opened the app: why the list exists, how it lives with them, and what
 * happens when they choose to sync or to install the extension. The reference material is the guide; the fine print is
 * the legal pages. This page carries no script, no state and no key, and can be read before any vault exists.
 */

const link = (href, label, primary = false) =>
  `<a class="about-button${primary ? ' about-button-primary' : ''}" href="${href}">${label}</a>`;

const figure = (src, alt, caption) =>
  `<figure class="about-shot"><img src="${src}" alt="${alt}" /><figcaption>${caption}</figcaption></figure>`;

/** The page and its canonical path, or null when the path names nothing. */
export function aboutPage(pathname) {
  if (pathname !== '/about' && pathname !== '/about/') return null;

  return {
    canonical: '/about',
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark light" />
<title>Bookmarks — a small list that belongs to you</title>
<meta name="description" content="A bookmark vault that lives in your browser, sealed with a phrase only you know. Works offline; sync and browser collection are optional." />
<link rel="canonical" href="https://bookmarks.332321.xyz/about" />
<link rel="stylesheet" href="/docs/docs.css" />
</head>
<body class="about">
<header class="bar">
  <a class="brand" href="/">Bookmarks</a>
  <nav class="about-nav" aria-label="On this site">
    <a href="/">Open the vault</a>
    <a href="/docs">Guide</a>
    <a href="/legal/privacy">Privacy</a>
    <a href="/legal/terms">Terms</a>
  </nav>
</header>

<main class="about-shell">
  <nav class="about-index" aria-label="On this page">
    <p>On this page</p>
    <ol>
      <li><a href="#why">Why it exists</a></li>
      <li><a href="#the-list">The list</a></li>
      <li><a href="#the-phrase">The phrase</a></li>
      <li><a href="#what-if">If the service ends</a></li>
      <li><a href="#another-device">Another device</a></li>
      <li><a href="#collected">The extension</a></li>
      <li><a href="#rules">What counts</a></li>
      <li><a href="#quiet">Quiet by design</a></li>
      <li><a href="#who">Who it is for</a></li>
    </ol>
  </nav>

  <section class="about-hero">
    <div class="about-hero-copy">
      <p class="about-kicker">Bookmarks</p>
      <h1>A small list that belongs to you.</h1>
      <p class="about-lede">Most bookmark services take a list that was yours and put it on somebody else's computer. This one leaves it in your browser, sealed with a phrase only you know. It works offline, it asks nothing of you, and it is still there when the network is not.</p>
      <p class="about-actions">${link('/', 'Open the vault', true)}${link('/docs', 'Read the guide')}</p>
      <p class="about-note">Free to use locally, for good. The Firefox extension is published on <a href="https://addons.mozilla.org/addon/bookmarks-collected-links/">addons.mozilla.org</a>; hosted sync is in private testing with invited people.<br />New here? The app opens a welcome screen where you can create a vault.</p>
    </div>
    <div class="about-hero-art">
      ${figure('/docs/img/app-list.png', 'The bookmark list with its toolbar, rows, addresses, uses and last-used dates.', 'The vault, on this device.')}
    </div>
  </section>

  <section id="why">
    <p class="about-kicker">The idea</p>
    <h2>Why another place to keep links</h2>
    <p>Because a bookmark list is small, personal, and easy to lose. It ends up spread across browsers, accounts and devices. The places that promise to keep it usually want an email address, a profile and a reason to come back. None of that is needed to remember a good page.</p>
    <p>Bookmarks starts from the opposite end. The list is yours first. It is opened in your browser, kept there, and opened with a phrase you write down once. The service that serves the page cannot read it. If you never want another device to see it, you never have to tell the service anything at all.</p>
  </section>

  <section id="the-list">
    <p class="about-kicker">The vault</p>
    <h2>A list that lives with you</h2>
    <p>Add an address, give it a name, open it when you need it. Search without a request, sort by what you use most, import a list you kept somewhere else. Each row carries the address, how often it was opened and when you last used it — a quiet record of what was useful, not a feed.</p>
    ${figure('/docs/img/app-list.png', 'The bookmark list with its toolbar, rows, addresses, uses and last-used dates.', 'The list view: names, addresses, uses and dates, when you want the detail.')}
    ${figure('/docs/img/pills.png', 'The pill view: compact coloured tiles with a name and a count, above the rules section.', 'The pill view is the everyday one: each site a small tile with its count beside it.')}
  </section>

  <section id="the-phrase">
    <p class="about-kicker">The key</p>
    <h2>One phrase, not an account</h2>
    <p>There is no sign-up form. Twenty words are generated the first time you open the app, drawn from the EFF long wordlist — about 259 bits of randomness. Those words are the account, the sign-in and the key. The list is encrypted in the browser with Argon2id and AES-256-GCM before it is saved; the server keeps bytes it cannot read, and its sign-in proof uses a post-quantum key.</p>
    <p>That also means nobody can reset it for you. Losing the words loses the vault — there is no back door, not even for the person running the service. Keep them written down, or keep an export you made yourself. In exchange, no one can take the list away by closing an account.</p>
  </section>

  <section id="what-if">
    <p class="about-kicker">The boundary</p>
    <h2>If this service disappears</h2>
    <p>The vault does not live here. Three things hold different pieces, and none of them needs the others to keep your list readable.</p>
    <div class="about-flow">
      <div class="about-flow-box about-flow-box-browser">
        <span class="about-flow-tag">This browser</span>
        <strong>Your vault</strong>
        <p>Bookmarks and counts, sealed with a key made from your phrase. Adding, editing and searching work with no network.</p>
      </div>
      <div class="about-flow-arrow" aria-hidden="true">→</div>
      <div class="about-flow-box about-flow-box-server">
        <span class="about-flow-tag">This server, only if sync is on</span>
        <strong>A sealed copy</strong>
        <p>One blob the server cannot open, beside a small account record. It can be deleted, and the local list stays.</p>
      </div>
      <div class="about-flow-arrow" aria-hidden="true">+</div>
      <div class="about-flow-box about-flow-box-extension">
        <span class="about-flow-tag">Your device, only if installed</span>
        <strong>Visited addresses</strong>
        <p>Kept by the extension in its own local storage. Removing it removes that list; it never held your vault.</p>
      </div>
    </div>
    <p>Write down the twenty words and keep an export. Those are the only things you need to carry the list forward.</p>
  </section>

  <section id="another-device">
    <p class="about-kicker">In private testing</p>
    <h2>When you want it on another device</h2>
    <p>Hosted sync is currently offered only to invited testers. For them, one sealed copy is kept on the server. Another device with the same phrase can load it, and counts from separate devices add together instead of overwriting each other. Turn it off and the local list keeps working exactly as before.</p>
    <p>Sync is a convenience, not a requirement. The first time you open the app on a new device, nothing has to happen at all.</p>
  </section>

  <section id="collected">
    <p class="about-kicker">Firefox extension</p>
    <h2>Let the browser tell you what it opened</h2>
    <p>The companion extension is published on <a href="https://addons.mozilla.org/addon/bookmarks-collected-links/">addons.mozilla.org</a> for Firefox desktop; Chromium-based desktop browsers load their parcel from the <a href="https://github.com/Aravinth-Earth/bookmarks/releases">GitHub release</a>. It keeps a second, local list of the addresses this browser opened. It is not part of the vault. Nothing enters your bookmarks until you decide a row is worth keeping and add it. Install steps for both browser families are on the guide’s <a href="/docs/releases">Releases page</a>.</p>
    ${figure('/docs/img/collected.png', 'The collected section listing addresses this browser opened, with their visits.', 'Collected links sit under your list, clearly separate from it.')}
    <p>It records the address only — never the page text, forms or keystrokes — and it makes no network request. You can pause it, exclude sites, and remove it whenever you like.</p>
  </section>

  <section id="rules">
    <p class="about-kicker">Your call</p>
    <h2>You decide what counts</h2>
    <p>A video site can be one row instead of a hundred; a profile can keep its own count; a site you never want to see can be excluded. Those rules live with the vault and are obeyed by the extension, so a choice made on one device reads the same everywhere.</p>
    ${figure('/docs/img/rules.png', 'The rules section with per-site counting choices.', 'Rules are written in plain words, beside the list they affect.')}
  </section>

  <section id="quiet">
    <p class="about-kicker">By design</p>
    <h2>Built to stay quiet</h2>
    <p>No third-party code, no advertising identifiers, no reading of your pages. There is one first-party counter: a small script served from this site's own origin (/e.js) that reports only back here (/e). It records a page view and which control you used, or an outcome such as an unlock, restore, import, export or sync succeeding or failing, in coarse categories. It sets no cookie, keeps no identifier, reaches no third-party host and holds only aggregate counts. It never sends a bookmark title, address, domain, tag or folder name, a search term, your passphrase or any key material — that is the promise this app is built on. The one request that leaves this site is for a site's favicon when you add its address, and that site sees only that this service asked.</p>
    <p>The count on a row changes when you open it — a left click or a right click, here or in the browser if the extension is installed. The bookmark's own sheet explains how much was counted here and how much elsewhere. It is a count, not a profile.</p>
  </section>

  <section id="who">
    <p class="about-kicker">Who it is for</p>
    <h2>For a list you actually keep</h2>
    <div class="about-grid">
      <div class="about-card"><h3>If you work offline</h3><p>Add, search, edit and import without a connection. The list does not wait for a server to answer.</p></div>
      <div class="about-card"><h3>If you mind who holds your data</h3><p>The words never leave the browser. A hosted copy exists only if you ask for one, and even then it is sealed.</p></div>
      <div class="about-card"><h3>If you like a small tool</h3><p>One page, one list, twenty words. Nothing to configure before it becomes useful.</p></div>
    </div>
  </section>

  <section class="about-close">
    <p class="about-kicker">Start</p>
    <h2>An empty list is a good place to begin.</h2>
    <p>Open the app, write down the twenty words it gives you, and add the first address. Everything else can wait.</p>
    <p class="about-actions">${link('/', 'Open the vault', true)}${link('/docs/start', 'Get started in the guide')}</p>
  </section>

  <footer class="about-footer">
    <p><a href="/docs">Guide</a> · <a href="/legal/privacy">Privacy</a> · <a href="/legal/terms">Terms</a> · <a href="mailto:aravinth@332321.xyz">Contact</a></p>
    <p>A project by Aravinth. The story is here; the details are in the guide.</p>
  </footer>
</main>
</body>
</html>`
  };
}
