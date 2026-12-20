/**
 * The legal reading, served from the app's own origin.
 *
 * The product has three very different boundaries: a vault that never leaves the browser, an optional sealed copy on
 * the server, and an optional extension that keeps addresses on the device. One blanket privacy statement would blur
 * all three, so each is written separately and the table says which layer holds what. No script, no state, no vault.
 */

export const LEGAL_PAGES = [
  {
    slug: 'privacy',
    title: 'Privacy',
    lede: 'Three layers, three different boundaries: the vault in your browser, the optional sealed copy on the server, and the optional extension on your device. This page says what each one keeps.',
    sections: [
      {
        heading: 'The short version',
        body: [
          'The vault is sealed in this browser with Argon2id and AES-256-GCM under a key derived from your 20-word phrase. Adding, editing, searching and importing do not contact this server at all.',
          'Hosted sync is in private testing with invited people and is off until you turn it on. When it is on, the server holds one encrypted blob and a small account record. It cannot read a bookmark, a name or a count.',
          'Usage data is optional and off until you choose. The hosting layer still processes request metadata to deliver and protect the service, as any web host does.',
          'The extension is a separate install. It keeps visited addresses in its own local storage; a row enters the vault only when you add it there, and the extension makes no network request.'
        ]
      },
      {
        heading: 'One product, three boundaries',
        body: [
          '<div class="table-wrap" tabindex="0" role="region" aria-label="Product boundaries"><table><thead><tr><th>layer</th><th>what it keeps</th><th>where</th><th>who can read it</th></tr></thead><tbody>' +
            '<tr><td>Local vault</td><td>Bookmarks, names, counts, preferences</td><td>IndexedDB in this browser, sealed</td><td>Only someone with the phrase</td></tr>' +
            '<tr><td>Hosted sync (optional)</td><td>One sealed blob; account dates, plan, size, signed-in places</td><td>This service</td><td>The blob: only someone with the phrase. The record: the operator</td></tr>' +
            '<tr><td>Extension (optional)</td><td>Addresses this browser opened, with visit counts</td><td>Extension storage on this device</td><td>Whoever uses this browser profile</td></tr>' +
            '<tr><td>Usage data (optional)</td><td>Hashed random install id, app version, vault format, bookmark range, sync state, platform class, last-active day, aggregate country</td><td>This service</td><td>The operator, as aggregates; never a phrase, account id, URL or bookmark</td></tr>' +
            '</tbody></table></div>'
        ]
      },
      {
        heading: 'Layer one: the vault in your browser',
        body: [
          'The vault is encrypted with AES-256-GCM under a key derived from your phrase. The phrase and the key stay in the browser; they are never sent to this server. The server cannot open the blob even if it keeps a copy.',
          'Without sync, no bookmark data leaves the device. There is no account form, no email address and no advertising cookie. Usage data is the only application-level report that can leave the device, and only after you choose to share it. Icons are the other outbound request: when you add an address, this server asks that site for its favicon, and the site learns only that this service asked.',
          'Opening the app, adding a bookmark and searching the list are local actions. Keeping the phrase is your responsibility: there is no recovery path, and an export you make yourself is the only backup.'
        ]
      },
      {
        heading: 'Layer two: hosted sync, only if you switch it on',
        body: [
          'Sync uploads the same sealed blob. Alongside it the account object keeps: the account id, the creation and last-seen dates, the plan label, the sealed size in bytes, the default or operator-set cloud limit, whether sync was last paused, and a list of signed-in places. The account also stores the current sign-in public key so a proof can be checked. A place records whether the client said phone, computer or unknown, and, when the request carried it, a coarse operating system, browser family and country. The raw user agent and the caller\'s address are not stored. A sign-in lasts 30 days and is removed when it expires or is ended.',
          'The auth secret derived from your phrase can sign in and cannot decrypt. The account id cannot sign in. The server holds neither the phrase nor the vault key.',
          'Deleting an account from Settings removes the sealed copy, the sessions and the account record. A short dated tombstone remains so a device that still has the phrase is told the account was deleted instead of quietly creating a new one. Settings also offers deleting the cloud copy while keeping the local vault: that removes the same server copy and sign-ins, keeps the local vault, and turns sync off. Only that device may later re-create the account id, and only with a fresh invite code.',
          'Hosted sync is invite-only during testing and nobody is charged today. No payment details are collected by this service.'
        ]
      },
      {
        heading: 'Layer three: the optional extension',
        body: [
          'The extension is a separate, opt-in install. It asks for tabs, storage, alarms and unlimitedStorage, and history only for the import. A finished page load is one visit: it records the address, the UTC moment it loaded, whether it was a private window, and whether it came from a live visit or the history import. It never records page contents, form fields, keystrokes, the clipboard or search terms. The vault\'s own address is excluded.',
          'Browsing history is not read at install or on a timer. The history permission is requested only when you press “Bring in this profile\'s history”, and only for that one import.',
          'The visit log lives in the extension\'s own local storage on this device. It is never synced, never enters the sealed vault by itself, and the extension makes no network request. Collection can be paused and exclusions can be set; there is no retention window and no row limit, so visits stay until removed. Rows counted by earlier versions are kept once as a marked total with no per-visit times. Removing the extension removes its log; the vault is unaffected.',
          'Private windows are left out unless you opt in.'
        ]
      },
      {
        heading: 'Optional usage data and public statistics',
        body: [
          'When you create a vault, or open an existing one after this version, the app asks once whether to share anonymous usage. “Keep private” is always available, and the choice can be changed in Settings → Usage data.',
          'The basic tier sends: a random installation id (stored locally, hashed by this server), app version, vault format, word count, a bookmark count range, sync on/off, platform class, last-active day, and a country code taken from the request by the hosting layer. The detailed tier additionally sends the exact bookmark count. No URL, bookmark name, phrase, account id, raw user agent or address is sent, and no device fingerprint is computed.',
          'The purpose is to count reporting vaults, understand active use, and plan format upgrades and hosted capacity. The legal basis is your consent. The random id is removed when you opt out or delete the vault; raw installation rows are kept for 90 days after the last sighting and daily aggregates for two years.',
          'The operator may publish aggregate statistics, such as the number of reporting vaults and the format mix. Published figures are rounded, suppressed below a minimum group size and delayed; they never identify a person or a vault. The hosting layer’s request metadata (IP, path, timing, country) is processed by Cloudflare to deliver and protect the service and is not stored by this application.',
          'Separately from that opt-in report, this app and this guide load a first-party usage counter from this same origin (/e.js, reporting to /e). It records a page path, the name of a control that was used or a select value, a coarse event name, the date and whether the request looked like a browser or a crawler, as aggregate counters. It stores no cookie, no IP address, no user-agent, no identifier, and never a bookmark, a URL you visited, a search term, a phrase or a key. The page /usage explains it.'
        ]
      },
      {
        heading: 'What this service does not gather',
        body: [
          'No page text from the sites you bookmark, no browsing history beyond the explicit import, no precise location, no keystrokes, no advertising identifiers, and no installation-linked usage report unless you opt in. An opted-in report never includes a URL, a bookmark name, an account id or a phrase. The first-party counter above has no identifier to link to a person or a vault.'
        ]
      },
      {
        heading: 'Your choices',
        body: [
          'Lock the vault to forget the key on this device. Export a sealed or plain copy whenever you like. Turn sync off, end a signed-in place, delete the cloud copy while keeping the local vault, or delete the account from Settings. Change or stop usage data in Settings → Usage data; stopping removes the hashed installation row. Uninstall the extension to delete its local list. There is no account to close by email because there is no email account.'
        ]
      },
      {
        heading: 'Changes and contact',
        body: [
          'If this statement changes, the new version replaces this page and its date is updated below. Questions can be sent to aravinth@332321.xyz.'
        ]
      }
    ]
  },
  {
    slug: 'terms',
    title: 'Terms',
    lede: 'Plain-language terms for a small, self-hosted service: what is offered, what is yours to keep, and what is not promised.',
    sections: [
      {
        heading: 'What this is',
        body: [
          'Bookmarks provides a bookmark list that is sealed in your browser and, optionally, a hosted copy of that sealed list. The local vault works with no account and no network. Hosted sync and the companion extension are both optional and are described separately below.'
        ]
      },
      {
        heading: 'The phrase is the account',
        body: [
          'There is no sign-up form. The 20-word phrase derives the vault key and the sign-in key. Anyone who has the phrase can open the vault; nobody who lacks it can, including the operator. There is no password reset and no recovery. Losing the phrase loses the vault, and you are responsible for writing it down or keeping an export.'
        ]
      },
      {
        heading: 'Your data',
        body: [
          'You keep ownership of the bookmarks you put in the vault. The service holds only ciphertext it cannot read. Do not put material in a bookmark that you are not allowed to keep or share. The extension records addresses on your own device; what you collect there is under your control and can be removed with the extension.'
        ]
      },
      {
        heading: 'Optional usage data and public statistics',
        body: [
          'Usage data is optional and off until you choose to share it. It is never required to use the local vault or hosted sync, and opting out does not reduce features or service quality. The categories are described in the privacy page; you can change the choice in Settings → Usage data.',
          'The operator may publish aggregate, rounded statistics about reporting vaults, formats and capacity. No individual vault, account, phrase, URL or bookmark is published or sold. Aggregate statistics remain available after you opt out; the link to your hashed installation row is removed.'
        ]
      },
      {
        heading: 'Free local use and optional hosted sync',
        body: [
          'The local vault is free for everyone, forever. Hosted sync is offered during testing without charge, is limited by an account cap and requires an invite code. It can change or end; the local vault keeps working without it. If paid hosting is introduced later, its price and limits will be stated before they apply, and paying would buy the hosted copy and its space, not the vault.'
        ]
      },
      {
        heading: 'Acceptable use',
        body: [
          'Do not try to break the service, probe other accounts, overwhelm the rate limits, or use the vault to store material you have no right to hold. An account can be disabled or ended by the operator if it is abused. The operator can also end the service as a whole; the local vault and your own exports remain yours.'
        ]
      },
      {
        heading: 'Availability and changes',
        body: [
          'The service is provided as it is, without a promise of uptime. Features, limits and these terms can change. The current version of this page is the one that applies; a material change will be noted here with its date.'
        ]
      },
      {
        heading: 'No warranty, limited liability',
        body: [
          'The software is offered under its AGPL licence, without warranty of any kind. Because the phrase is the only key, the operator cannot recover a lost vault and is not liable for a loss caused by losing it, by deleting it, or by using the service. Nothing here removes rights you cannot give up under the law where you live.'
        ]
      },
      {
        heading: 'Contact',
        body: ['Questions about these terms can be sent to aravinth@332321.xyz.']
      }
    ]
  }
];

const slugOf = (text) =>
  String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/, '');

const sectionHtml = (section) => {
  const parts = section.body
    .map((part) => (/^<(?:div|table|ol|ul|pre)\b/.test(part) ? part : `<p>${part}</p>`))
    .join('');
  return `<section id="${slugOf(section.heading)}"><h2>${section.heading}</h2>${parts}</section>`;
};

const navHtml = (current) => `<aside class="side legal-side">
  <p class="side-label">Reading</p>
  <nav aria-label="Legal pages">
    ${LEGAL_PAGES.map(
      (page) =>
        `<a class="legal-link${page.slug === current ? ' is-current' : ''}" href="/legal/${page.slug}">${page.title}</a>`
    ).join('')}
  </nav>
  <p class="side-label">Also</p>
  <nav aria-label="Elsewhere">
    <a class="legal-link" href="/about">About Bookmarks</a>
    <a class="legal-link" href="/docs">Guide</a>
  </nav>
</aside>`;

/** A legal page and its canonical path, or null when the path names nothing. */
export function legalPage(pathname) {
  if (pathname === '/legal' || pathname === '/legal/') {
    return {
      canonical: '/legal',
      html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Legal · Bookmarks</title>
<meta name="description" content="Privacy and terms for the Bookmarks vault, its optional hosted sync and its optional browser extension." />
<link rel="canonical" href="https://bookmarks.332321.xyz/legal" />
<link rel="stylesheet" href="/docs/docs.css" />
</head>
<body class="docs legal">
<header class="bar"><a class="brand" href="/">Bookmarks</a><a class="app-link" href="/">Open the vault</a></header>
<main class="shell">
  ${navHtml('')}
  <article class="legal-article">
    <p class="kicker">Legal</p>
    <h1>Privacy and terms</h1>
    <p class="lede">Three layers, three boundaries. Read the one that applies to how you use Bookmarks.</p>
    <ul class="legal-cards">
      ${LEGAL_PAGES.map(
        (page) => `<li><a href="/legal/${page.slug}"><strong>${page.title}</strong><span>${page.lede}</span></a></li>`
      ).join('')}
    </ul>
  </article>
</main>
<footer><p>Updated 1 December 2026. Questions: aravinth@332321.xyz.</p></footer>
</body>
</html>`
    };
  }

  const match = /^\/legal\/([a-z-]+)\/?$/.exec(pathname);
  const page = match ? LEGAL_PAGES.find((entry) => entry.slug === match[1]) : null;
  if (!page) return null;

  return {
    canonical: `/legal/${page.slug}`,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark light" />
<title>${page.title} · Bookmarks</title>
<meta name="description" content="${page.lede.replace(/"/g, '&quot;')}" />
<link rel="canonical" href="https://bookmarks.332321.xyz/legal/${page.slug}" />
<link rel="stylesheet" href="/docs/docs.css" />
</head>
<body class="docs legal">
<header class="bar"><a class="brand" href="/">Bookmarks</a><a class="app-link" href="/">Open the vault</a></header>
<main class="shell">
  ${navHtml(page.slug)}
  <article class="legal-article">
    <p class="kicker">Legal · updated 1 December 2026</p>
    <h1>${page.title}</h1>
    <p class="lede">${page.lede}</p>
    ${page.sections.map(sectionHtml).join('')}
  </article>
</main>
<footer><p>${LEGAL_PAGES.map((entry) => `<a href="/legal/${entry.slug}">${entry.title}</a>`).join(' · ')} · <a href="/about">About</a> · <a href="/docs">Guide</a></p></footer>
</body>
</html>`
  };
}
