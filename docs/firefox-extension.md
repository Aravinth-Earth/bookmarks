# The Firefox build

The collector runs in Firefox from the same `extension/` folder. Only the manifest inside
the Firefox zip differs; `background.js`, the bridge and the collector logic are the same
files, so there is no second copy of the behaviour to keep in step.

## Build it

```sh
npm run package:extension:firefox
```

That writes `dist/bookmarks-extension-firefox-<version>.zip`. It contains the same file set
as the Chromium parcel, in the same order, with `manifest.json` rewritten for Firefox. The
Chromium zip and the release the guide names are untouched: a Firefox build changes no
source file.

## What the manifest says instead

| Key | Chromium (source) | Firefox (in the zip) |
|---|---|---|
| `background` | `service_worker: background.js` | `scripts: [background.js]`, `type: module` |
| `minimum_chrome_version` | present | removed |
| `host_permissions` | — (a content-script match is the grant) | the one host the bridge runs on |
| `browser_specific_settings.gecko` | — | `id`, `strict_min_version: 115.0`, and `data_collection_permissions: { required: ["none"] }` |

Firefox runs Manifest V3 as a non-persistent **event page**, not a service worker. The
`chrome.*` namespace returns promises there from Firefox 106, and module background scripts
are supported from Firefox 112, so the code that `await`s `chrome.storage.local.get(...)`
runs unchanged on 115 ESR and newer.

Since November 2025 AMO requires every new extension to declare what it collects or transmits
through `browser_specific_settings.gecko.data_collection_permissions`. This one makes no network
request (`connect-src 'none'`) and its list stays in the browser, so it declares `none`. Firefox
140 and newer show that declaration in the install prompt; on older versions the vault's own
collection question is the consent the person answers.

## Install it (temporary, for testing)

1. Unzip the parcel into a folder you will keep.
2. Open `about:debugging#/runtime/this-firefox`.
3. **Load Temporary Add-on…** → pick `manifest.json` inside that folder.
4. Open `about:addons` → **Bookmarks — collected links** → **Permissions**, and allow
   access to `https://bookmarks.332321.xyz`.

The fourth step is not cosmetic. Firefox treats MV3 host permissions as a choice the person
makes, so the bridge does not run until that access is allowed — and without the bridge the
vault cannot see the collected list.

Temporary installs are removed when Firefox restarts. For a permanent install the parcel
must be signed: upload it to addons.mozilla.org as an unlisted add-on, then install the
signed file. A signed build is the same bytes; nothing in the repository changes.

## What to check

- The toolbar icon opens `https://bookmarks.332321.xyz/`.
- A page opened in another tab appears under **Collected links** in the vault.
- **Add** turns a row into a bookmark, with its visit count.
- The extension still makes no network request: the manifest keeps
  `connect-src 'none'`, and `npm run check` fails if that changes.
- Private windows: Firefox's own **Run in Private Windows** toggle is the permission; the
  vault reports whether it is on.

## Why there is no automated run

The browser suite drives Chromium, which can load an unpacked extension from a path.
Playwright has no supported way to load an extension into its Firefox, so Firefox acceptance
is the manual list above. The manifest transform is covered by
`tests/extension-package.test.mjs`: the parcel is opened again and its `manifest.json` read
back, so a build that drops the event page, the Gecko id or the host permission fails before
it is released.

## Not in this build

- No listing on addons.mozilla.org.
- No Firefox for Android testing.
- No local-server toolbar target. The dev builder that points the toolbar at
  `127.0.0.1` is a Chromium development copy; a Firefox local build would need the same
  rewrite of `VAULT_HOME_URL` and its own acceptance pass.
