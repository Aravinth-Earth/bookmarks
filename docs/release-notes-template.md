# Collected links {{VERSION}} — the parcels

The optional companion for the bookmark vault at <https://bookmarks.332321.xyz/>, built from this repository and
nothing else. This is the copy to attach to the `{{TAG}}` release; the release body is this file with the
heading removed.

| | |
|---|---|
| Version | `{{VERSION}}` (from `extension/manifest.json`) |
| Chromium parcel | `{{FILE}}` — {{SIZE}} bytes, {{FILES}} files, stored (uncompressed, fixed timestamps) |
| Chromium SHA-256 | `{{SHA256}}` |
| Firefox parcel | `{{FIREFOX_FILE}}` — the same files with the Firefox manifest; its `.sha256` and size are beside it. The signed build is published on addons.mozilla.org |
| Built from | `extension/` at the commit tagged `{{TAG}}` on `main` |
| Browsers | Chromium 116 or newer (Chrome, Brave, Edge), unpacked — tested on Brave and Chrome. Firefox desktop 115 or newer, published on addons.mozilla.org — tested on Firefox 162 |

## Install

Install steps for both browser families are maintained in one place:
<https://bookmarks.332321.xyz/docs/releases>. It covers the Chromium-based desktop unpacked load from this
release, the Firefox desktop install from addons.mozilla.org, the host permission Firefox asks for and a
temporary developer load of the Firefox parcel.

## What is in it

- Addresses the browser opens, kept as plain text in `chrome.storage.local` on that device and never sent
  anywhere. Only the address and a count: no titles, no page text, no referrer.
- One row per address, folded at read time into a site, a host or a page — so changing how a site is recorded
  never loses a count.
- The vault decides: collection on or off, a record level per site, exclusions for a site, a hostname or one
  path, retention, a row limit, a daily cap, a visit floor, private windows. Every change is sealed into the
  vault and pushed to the extension, so a reinstall picks up what the vault already decided.
- A six-hourly tidy that applies the retention and the row limit, and a toolbar badge that says when the vault
  has not answered yet and stays silent after it has.
- Nothing that reaches the network: the pages set `connect-src 'none'`, and `npm run check` fails on a `fetch`,
  an `XMLHttpRequest`, a beacon, a socket or a native message in the extension.

## Permissions

| Permission | Why |
|---|---|
| `tabs` | To see the address of a tab that has just finished loading. The platform has no narrower permission for that, so the install warning reads "read your browsing history". |
| `storage` | The list itself, in the browser profile. |
| `alarms` | One wake-up every six hours for the tidy. |
| `unlimitedStorage` | Removes the browser's 10 MB ceiling on the local list, so a long list is not silently cut off. |

`history` is **not** one of the permissions this install asks for. It is optional and it is asked for later, on the
extension's own import page, only if you press *Bring in this profile's browsing history* in the vault: that button
opens the page, the page's button asks the browser for the permission, and only then does the single read happen.
The permission is handed back when the read finishes. Declining leaves the collected list exactly as it was.
Nothing from before the install is here otherwise, and the vault's own file import (Settings → Import) is the
other way an older address arrives.

## Updating the Chromium unpacked copy

There is no Chrome Web Store listing and no updater. Unzip a newer Chromium parcel over the folder's contents (keep the
folder), then press the reload arrow on the card at `brave://extensions`. The version line changing is the
confirmation. The collected list is in the browser profile, not the folder, so replacing files keeps it.

## Checking the download

```sh
shasum -a 256 bookmarks-extension-{{VERSION}}.zip bookmarks-extension-firefox-{{VERSION}}.zip      # macOS
sha256sum bookmarks-extension-{{VERSION}}.zip bookmarks-extension-firefox-{{VERSION}}.zip          # Linux
```

A rebuild from the same tree is byte-identical, so a mismatch means the file did not arrive as it was built.
The release also carries a `.sha256` file beside each zip, the same digest in a file, for a script that checks
the download without reading this page. To rebuild:

```sh
git worktree add /tmp/parcel extension-v{{VERSION}}
cd /tmp/parcel && npm run package:extension && npm run package:extension:firefox && sha256sum dist/*.zip
```

## Limits worth knowing

- Chromium installs are unpacked; there is no Chrome Web Store listing yet. The Firefox build is published
  on addons.mozilla.org; the Firefox parcel on the release is for a temporary developer load.
- The extension is opt-in twice: the browser asks at install, and the vault asks before a single address is
  counted.
- Hosted sync is separate from this parcel and still invite-only during the test; the local vault and this
  extension work with no account and no network.
- The credential-shaped query parameters the extension strips are a denylist, not a guarantee. A secret in a
  parameter nobody would guess is still stored, on that device, which is why the file never leaves it.
