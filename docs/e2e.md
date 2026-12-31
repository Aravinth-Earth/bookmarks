# End-to-end tests

Real browser, real extension, real Worker. Playwright drives a Chromium profile with `extension/` loaded and the app
served by `wrangler dev`; nothing is mocked except the pages the tests ask the browser to open, and — in
`invite.spec.mjs` — the server's refusal answers, because the local server takes no code.

## Running them

```sh
npm install
npx playwright install chromium   # once per machine
npm run test:e2e
```

`npm test` stays what it was — `node --test`, no dependencies — and the end-to-end suite is a separate command because
it needs a browser.

## Where things come from

Nothing in the suite names a path on the machine it was written on:

| What | How it is found |
|---|---|
| the extension | `tests/e2e/fixtures.mjs` resolves `../../extension` from its own location |
| the app | `wrangler dev` on `E2E_PORT` (default 8899), started and stopped by Playwright |
| the browser | Playwright's own Chromium, `npx playwright install chromium` |
| the pages a test "visits" | a Playwright route answering `https://e2e.local/**`, so no network is needed |
| a different target | set `E2E_BASE_URL=https://bookmarks.332321.xyz` and no server is started |

`wrangler dev` writes into `.wrangler/e2e-state-<port>`, which is ignored by git and removed before each run: the
registry allows a small number of accounts on this machine, so a creation test would otherwise meet a full server on
its second pass and fail for a reason that has nothing to do with the code. Two `--var` flags change the run's server
only: the cap is sixteen, because the suite's sync tests each create one account and four workers run several side by
side, and `E2E=true` opens one dev-only route that mints an invite code. Creation is invite-only in production, so
the fixture mints a code per profile instead of opening a second creation path. `invite.spec.mjs` still stubs its own
refusal answers. Pointed at someone else's server (`E2E_BASE_URL`), nothing is removed and no var is changed; supply
`E2E_INVITE` if that server must create accounts.

## The offline suite

`offline-*.spec.mjs` runs the local vault with no Worker and no network at all: the static files in `public/` are
served as they are, the API answers nothing, and every page a test "visits" is a Playwright route on `e2e.local`.
It is the place for offline behaviour — the derived-count visit model, import/export, the sealed backup, the wipe,
keyboard and accessibility, layout at three widths, XSS through a name, and generous performance budgets.

```sh
npm run test:e2e:offline             # starts scripts/offline-server.mjs on 127.0.0.1:8792; two workers by default
E2E_WORKERS=1 npm run test:e2e:offline
```

`playwright.offline.config.mjs` runs only `offline-*.spec.mjs`, sets `E2E_BASE_URL` to the loopback origin so the
extension built by `tests/e2e/fixtures.mjs` is pointed at it for the collection tests, and starts the static server
unless one is already answering there (so an existing `python3 -m http.server 8792 --directory public` is reused).

| File | Flows |
|---|---|
| `offline-helpers.mjs` | the shared harness: fresh browser context per test, create/unlock/lock, settings pane walking, add form, list rows, visit-log seeding |
| `offline-vault.spec.mjs` | create, normalise, invalid and duplicate refusals, edit and cancel, delete and Undo, pin, search, sort, category filter, pills vs list, view/sort persistence, lock and wrong phrase, no plaintext after lock, settings panes |
| `offline-visits.spec.mjs` | derived counts from the local visit log, manual and opened visits, reload and unlock, most-used and last-used order, seeded log and malformed records, the insights page, no collection without the extension, an old document's click/uses/open slots adding once each, the persistent notice when the installed extension speaks an older bridge version, and its count rows becoming earlier counts that can be added by hand or by auto-add |
| `offline-io.spec.mjs` | plain JSON export/import round trip, Replace/Merge, invalid JSON, unsafe schemes skipped, legacy `sites.json`, browser HTML file, sealed backup restore on a new device and merge over a newer list, wrong phrase, non-backup file, clear this device, a version 3 earlier-count row upgraded without an old file doubling or lowering it |
| `offline-collected.spec.mjs` | the extension pointed at the static origin: three fold levels and their rollups, add-to-vault, auto-add, pause, clear, every request staying on the local origin |
| `offline-backup.spec.mjs` | profile backups carrying both the vault and the collected history in plain and sealed form, restored on a fresh profile, and a second import that doubles nothing |
| `offline-migration.spec.mjs` | the informed migration sheet: explain, sealed/plain backup with confirmation, verify the saved file (wrong, tampered, stale and fresh), migrate with read-back checks, stay locked changing nothing, failure with Try again and Start fresh from backup, a remembered device opening without the sheet, malformed old-database rows, a blocked old-database delete retried without doubling, and two tabs migrating the same vault |
| `offline-hardening.spec.mjs` | markup rendered as text, unsafe schemes, link targets and no render fetches, locked page hygiene, own-origin scripts, skip link, control names, focus management and rings, table roles, reduced motion, three viewports, live region, text contrast on the lock screen and list, cold-load timing, 200 bookmarks and 20,000 visits inside budgets |
| `offline-edge.spec.mjs` | URL normalisation edge cases, unicode search, `/` and `n` shortcuts, manual reorder with Alt+Arrow, category grouping, stay-unlocked, service-worker offline reload, browser HTML export, a corrupt stored record |

## The local sync suite

`local-*.spec.mjs` runs against the real Worker in local mode: `npm run local` on 127.0.0.1:8791 (a loopback request
plus `LOCAL=true`). It covers what needs the Durable Object — creating an account from a phrase and pushing the first
sealed copy, a second device loading the server copy with its phrase, visits crossing between the two devices as
sealed chunks, earlier-count slots crossing the same pipe and adding across profiles without doubling, an old server copy warning once and a fresh device reading the counts without it, a second profile migrating an old local vault and old visit database and merging with the synced copy, a profile with both old local and old server copies, and the server copy being pushed back cleaned, and turning sync off without losing the local vault.

```sh
npm run local &                       # in another terminal, on 8791
npm run test:e2e:local                # playwright.local.config.mjs; one worker
```

The sign-in limiter allows twenty requests a minute from 127.0.0.1 and each test creates an account, so a run may
wait out one minute window on its way to "Synced". The server keeps its Durable Object state between runs; stop it
or clear `.wrangler/local-state` to start from an empty server.

## What is covered

| File | Flows |
|---|---|
| `vault.spec.mjs` | create a vault, add, search, lock/unlock, duplicate refusal, wrong phrase, pills vs list, settings |
| `shell.spec.mjs` | the app draws with its own stylesheets with the site blocked, the offline shell installs and reloads, and every icon and the manifest are served |
| `collected.spec.mjs` | off by default, capture, repeat visits, approval, the vault's own count, batch add, dismiss, retention, per-site rule, clear, three fold levels |
| `edge.spec.mjs` | non-web pages, search narrowing the section, a `javascript:` address, and a browser with no extension |
| `roundtrip.spec.mjs` | a vault, a collected page, a sealed backup downloaded, the device wiped, the same vault restored |
| `a11y.spec.mjs` | names and labels, keyboard reach, focus rings and focus movement, live regions, table and heading structure |
| `layout.spec.mjs` | overflow and column tracks at phone, tablet and desktop, pills, settings modal, bulk bar, 200% zoom, 320px reflow |
| `ux.spec.mjs` | first run, refusals, search and sort, lock and unlock, settings, selection, undo, the activity lines a click writes, import and export |
| `perf-security.spec.mjs` | same-origin-only cold load, timings, security headers, sealed bytes, XSS through a name, lock hygiene |
| `invite.spec.mjs` | a server that needs a code: the field, the three refusals, the code never kept, a phone/monitor fit, and an account that already exists turning sync on without one |
| `two-devices.spec.mjs` | two real profiles, one phrase: the sealed backup carried across, a visit counted in each, the total added in both directions and again without climbing, each side's own share in the bookmark's sheet, and restoring an older backup without losing the later visit |
| `new-device.spec.mjs` | a device that holds nothing: the phrase, the server copy offered, loading it, starting empty, and what is said when the server cannot answer |
| `account-deletion.spec.mjs` | deleting from Settings with the phrase and a typed word, the wipe and lock on this device, and a second profile refused with "account deleted" instead of creating it again |
| `session-revocation.spec.mjs` | two profiles, one signs the other out from Connected places: the ended token is refused on its next request and the survivor keeps syncing; and a place that ends itself locks the page while the phrase still opens the local vault |
| `legacy-copy.spec.mjs` | a server copy sealed before the version was bound, opened on a device that holds nothing |
| `theme.spec.mjs` | dark regardless of the system setting, a light theme saved by an older build, and the picker |
| `setup.spec.mjs` | the install link, the consent question, the defaults, "keep it off", and that the question is asked once |

212 tests in twenty-seven files: 101 offline, 8 local-sync, the rest against the full Worker. A full run against
`wrangler dev` takes about eight minutes on four workers, about twenty on one (`E2E_WORKERS=1`); the offline suite
alone is about twelve minutes on one worker and about six on two.
 Every test opens its own browser profile, so running them side by side is safe; the performance
budgets are the one thing to re-read on an idle machine.

## When a requirement is not met

Write the test at the real requirement and mark it `test.fail`. The run stays green, the defect stays visible in the
file and in its comment, and fixing the app turns that test red with "passed unexpectedly" — the reminder to remove
the mark. A test softened to pass is worse than no test. Every pin the suite once carried has since been removed
because the defect behind it was fixed.

## What cannot be covered here

- **Private windows.** Playwright's persistent context has no incognito window, and the extension also needs the
  browser's own "allow in private windows" switch. Verify it by hand: turn on *Include private windows* in the
  vault, allow the extension in private windows at the extensions page, then open a private window and check the
  section does not change.
- **The icon fetch** for a real site, because the mock pages have no favicon. The pipeline is covered by the Worker's
  own tests.

## After a deploy: two switches the deployment does not carry

`wrangler deploy` writes the observability configuration from `wrangler.toml`, but two of its values are dropped on
the way and revert to the platform default (on):

- `bookmarks` — **Persist traces** comes back on (`traces.persist: true`). Traces record the request path, and every
  account route carries `/a/<accountId>/`; the event lines digest that id, so a persisted trace would publish it again.
- `bookmarks-admin` — the whole observability object comes back unset, which the platform reads as *on*. Its callback
  URL carries a live OAuth code and state in the query.

After deploying either Worker, check **Settings → Observability** (or the API: `GET /accounts/<acct>/workers/scripts/<name>/settings`
and read `result.observability`) and put them back:

```
# bookmarks — logs on, invocation logs off, traces off and not persisted
PATCH /accounts/<acct>/workers/scripts/bookmarks/settings   (multipart "settings" part)
{ "observability": { "enabled": true,
    "logs": { "enabled": true, "persist": true, "invocation_logs": false },
    "traces": { "enabled": false, "persist": false } } }

# bookmarks-admin — nothing kept
{ "observability": { "enabled": true,
    "logs": { "enabled": false, "persist": false, "invocation_logs": false },
    "traces": { "enabled": false, "persist": false } } }
```

The admin page says *Workers Observability is Disabled* when the second one is in place.
