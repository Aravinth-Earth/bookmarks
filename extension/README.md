# Collected links — the optional extension

An add-on for the vault at <https://bookmarks.332321.xyz/>. The vault works exactly as it does without it.
With it, the addresses you open are listed on this device, so you can add the ones worth keeping.

## What it keeps

Each page you open, as one row with its address and the moment it loaded, as plain text in the extension's own
IndexedDB (with settings and any earlier counted rows in `chrome.storage.local`), on this device. Not encrypted,
not in the sealed vault, and never sent anywhere: the extension makes no network request, and `npm run check` fails
if that stops being true.

Only the address and the time — not the page, not the title, not what you typed. The `#fragment` is dropped, embedded
credentials (`user:pass@`) are removed, and query parameters whose name says they are a credential (`token`,
`code`, `signature`, `session`, `password`, and the rest of a short list) are stripped before anything is written.
That list is not complete; a secret in a parameter nobody would guess is still stored, which is one more reason
the file stays on the device.

## What it asks for

- `tabs` — described by Brave and Chrome as "read your browsing history". There is no narrower permission that
  lets an extension see a tab's address.
- `storage` — the settings and any earlier counted rows.
- `alarms` — the tidy that runs every six hours and applies the exclusions you set.
- `unlimitedStorage` — removes the browser's 10 MB ceiling on that local list, so a long list is not silently cut
  off. It grants no access to a file or another site.

`history` is **not** asked for at install. It is the one permission the extension can be given later, from its own
import page: the vault's *Bring in this profile's browsing history* opens that page, and the button there asks for
the permission and then does the single read. The permission is handed back when the read finishes; importing again
asks for it again. Refusing leaves the collected list as it was.

The policy the store asks for is one page on the vault's own origin:
<https://bookmarks.332321.xyz/privacy/>. It is the section above written out — the visit rows, the settings and any earlier counted rows, beside what is
*not* read — with the justification for `tabs` in full. That
address is the one for the listing's privacy-policy field.

## Install from a release zip

A release carries `bookmarks-extension-<version>.zip`, built from this `extension/` folder and nothing else.
It is attached to the GitHub release at <https://github.com/Aravinth-Earth/bookmarks/releases>. There is no store
listing yet, so the zip is the same unpacked install with one fewer checkout.

1. Download the zip and unzip it somewhere permanent — the browser loads from that folder, so moving it
   afterwards breaks the install.
2. `brave://extensions` (or `chrome://extensions`) → turn on **Developer mode**.
3. **Load unpacked** → choose the unzipped folder.

[`INSTALL.md`](INSTALL.md) is that guide written for the person receiving the zip rather than for a checkout:
the same steps, plus the consent question the vault asks once, what each of the four permissions means, and
how an update is applied (replace the folder's contents, press reload — an unpacked extension never updates
itself).

## Install (unpacked, from a checkout)

1. `brave://extensions` → turn on **Developer mode**.
2. **Load unpacked** → choose this `extension/` folder.
3. After editing a file, press the reload arrow on the card. There is no build step.

That folder's manifest names only the hosted vault. To test against a local `npm run dev`, run
`npm run extension:dev` and load `dist/extension-dev` instead: it is the same folder plus one
loopback bridge match, and it is never the parcel that ships.

## Build the zip

```bash
npm run package:extension
```

That writes `dist/bookmarks-extension-<version>.zip`, the version taken from `manifest.json`. Every regular file
under `extension/` goes in once, in path order, at a fixed timestamp and stored uncompressed, so two builds of the
same checkout are byte-identical. A symlink inside the folder is refused rather than followed: the parcel never
reaches outside this repository.

Installing opens the vault's own page, which is where the one question is asked: *"this device's addresses, kept
here, nothing leaving it — collect?"* Nothing is counted until that is answered, and answering it one way or the
other is the only setup there is. The page is opened from the extension's own registered origin, only on a first
install — an update never interrupts whatever is open, and the vault states its policy again on the next unlock.

After that, **Settings → Collected links** holds everything else: what each site is recorded as, one rule per site
that records it differently, the exclusions, how long rows are kept and how many, the daily limit for new addresses,
the visit floor, and whether private windows are included. Every change is written into the sealed vault and pushed
to this extension.

The vault states that policy again on every unlock, so an extension that was reinstalled or updated picks up what
the vault already decided instead of starting from the defaults.

## Private windows

Off by default, and the browser's own setting decides it: allow this extension in private windows at
`brave://extensions` → Details (**Allow in Incognito**) or `about:addons` → Permissions in Firefox. Once allowed
there, a private-window visit is counted like any other.

## Exporting and restoring

The vault's **Settings → Export → Plain JSON** carries this list beside the bookmarks when the extension is
installed, and importing that same file puts the rows back in the collected list here rather than in the vault.
The sealed backup stays the vault only.

## Checking what it kept

From the service-worker console — a count and the policy, never the rows, because a console is a screen:

```js
chrome.storage.local.get('items').then((v) => Object.keys(v.items ?? {}).length)
chrome.storage.local.get('policy').then((v) => v.policy)
```

`items` is keyed by the canonical address; `policy` is the mirror of the vault's settings.

## Uninstall

Uninstalling asks the browser to delete what the extension stored. *Disabling* it deletes nothing, and a backup of
your browser profile keeps its own copy — uninstalling is a request, not a shredder. The vault is unaffected
either way.
