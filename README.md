# Bookmarks

An end-to-end encrypted, local-first bookmark vault, served at
<https://bookmarks.332321.xyz/>. There is a page describing it, with screenshots, at
<https://www.332321.xyz/w/bookmarks/>. The local vault is free for everyone, for good; the hosted
sync service is the paid part, and it is still being built.

The vault is sealed in the browser with AES-256-GCM under a key derived from a 20-word phrase.
The Worker holds one ciphertext blob per account and cannot read any of it; beside the blob it
keeps an account record — creation and last-seen dates, plan, sealed size, and the sessions signed
in on each device. Adding, editing, deleting, searching and importing all work with no network at
all; sync only ever moves the sealed blob.

## What this is not

- **No account, in the email sense.** The phrase is the account: it derives the account id, the
  auth secret and the vault key. The id is a hash of the phrase, or of the signing key that
  phrase derives, not an address, and there is nothing to sign up to.
- **No recovery.** Lose the phrase and the vault is unopenable, by construction. The only backup
  is an export you keep yourself.
- **No third-party code.** No CDN, no web font, no third-party analytics, no third-party tracker, no vendor icon
  service. The page loads only files this Worker serves. One first-party counter records a page view and a click name, with no identifier of any kind — see `/usage/`.

## Collected links (an optional extension)

Beside the vault there is an optional companion extension, in `extension/`. Installed, it records each page this
browser opens with the moment it happened and lists them under the vault's own list as a second section, where the
ones worth keeping can be added. It is a separate, opt-in install: the vault works exactly as it does without it.

Nothing collected is in the vault until it is added, unless automatic add is turned on. The visit log lives in the
extension's own local storage (IndexedDB), is never synced by the extension, and cannot reach the sealed blob on its
own. A plain JSON export from Settings includes the collected visits beside the bookmarks when the extension is
installed; importing that file puts the rows back in the collected log, not the vault. Collection on or off, the
retention window, private windows and automatic add are decided in Settings → Collected links inside the vault,
sealed with the vault and pushed to the extension.

Every visit is stored as one row: the full address and the UTC moment it loaded — nothing else. No count, no site, no
time bucket is ever stored; every one of them is computed when the list is read. The list folds the visits in three
levels — domains only, domains with their subdomains, or domains with subdomains and every page under them — and
changing the fold rewrites no row. The extension trims the buffer after the retention window (a year by default;
"until I clear them" keeps them), drops the oldest past a 10-million-row safety cap, and never touches the vault's own
log. An insights view counts the same visits by site, hour, day and profile.

The extension asks for `tabs` (the permission a browser describes as reading your browsing history), `storage`,
`alarms`, `unlimitedStorage`, and `history`; and makes no network request at all. `tabs` records a page load and
`alarms` applies the retention window every six hours. `history` is spent on one action a person presses — **Bring in
this profile's history** — and is never read at install, on a timer, or in the background. `npm run check` fails
if any of that stops being true.

The tabs already open when the extension is installed, or when collection is switched on, are recorded once into
the local list. The vault holds nothing until a row is added; adding a row the vault already holds keeps the visit
log as the one place its count is counted from, so later visits keep arriving.

Install steps for both browser families — Chromium-based desktop browsers and Firefox desktop — are maintained at
<https://bookmarks.332321.xyz/docs/releases>. When the page is newer than the installed extension, a persistent notice
above the list says so: visits captured in that gap are not saved as visits in the vault until the extension is updated
and the page reloaded. While that is true the page still reads the older extension's count rows into the earlier-visit
slots, lists each address with its count so it can be added by hand, and promotes them when automatic add is on; none
of those counts ever become invented visit times. A release carries both parcels, built from `extension/` by
`npm run package:extension` and `npm run package:extension:firefox`; `docs/firefox-extension.md` covers the Firefox
manifest difference. The invitation itself — one message, one code, and the first day's list — is operator material
and lives outside this repository, in `local/`.

## Layout

```
src/index.js                  the Worker: security headers, routing, the API, the icon proxy
src/vault.js                  one Durable Object per account: nonce, sessions, sealed vault
src/registry.js               one Durable Object that caps how many accounts may exist
src/invites.js                the codes that let one account be created while the cap holds
src/events.js                 the one shape a logged event has, and the digest it names an account by
public/crypto.js              phrase -> account id, key and auth secret; seal and open
public/vault.js               this device's copy: one sealed blob, a bounded history
public/bookmarks.js           the document: add, edit, delete, sort, filter, merge
public/sync.js                the client half: sign in, pull, push
public/wordlist.js            the 1,296 words a phrase is drawn from
tests/                        node --test, no dependencies
scripts/check.mjs             the guards that run before a deploy
extension/                    the optional companion extension (MV3, unpacked during development)
```

## Repository layout

- The root of this repository is the public app: the SPA in `public/`, the Worker and the Durable
  Objects that hold the sealed vaults, and the tests that gate a deploy.
- `admin/` is the operator view — the page that mints invite codes, sets the cap and shows account
  state. It is its own Worker on its own host, and it reaches the same Durable Objects through a
  cross-script binding. The public Worker never serves an operator route.
- `local/` is not part of the repository. It holds material for this deployment — the invitation
  kit, the store listing and its images, and QA notes — and git ignores it, so a clone has none of
  it and a publish cannot carry it.

Anyone running this for themselves gets both halves from this one checkout.

## Hosting

The app is served from **bookmarks.332321.xyz**, at the root of that host, on its own origin.
IndexedDB belongs to a host, not a path, so the remembered key cannot be read by any other page on
the site. The app is the whole of that host: no other page shares the origin, and the earlier
addresses — the path it was first served under on www, and a shorter host beside it — are gone
from the routes rather than redirected, so a stale link reaches nothing instead of arriving
somewhere new.

The host needs one proxied DNS record in the Cloudflare zone (an AAAA to `100::`, or a CNAME to
the apex); the Worker route does the rest.

### Running your own copy

This checkout is one deployment's source, so a fork has to rename a few things before it answers:

| Where | What to change |
|---|---|
| `wrangler.toml` | `name`, both `[[routes]]` patterns, `zone_name` |
| `src/index.js` | `APP_HOST`; the `Contact` and `Canonical` lines of `security.txt` |
| `src/about.js`, `src/docs.js`, `src/legal.js` | the `bookmarks.332321.xyz` links and canonicals |
| `admin/wrangler.toml` | `name`, the admin `[[routes]]` pattern, `zone_name` |
| `src/docs.js` | `EXTENSION_REPO`, if the extension releases live in your repository |

`workers_dev` and `preview_urls` are off, and the app answers only on `APP_HOST`: a bare
`*.workers.dev` host returns `421`. Set the routes before the first deploy rather than after.

Secrets are set on the deployment, never in the repository:

```sh
npx wrangler secret put ADMIN_SECRET      # at least 32 bytes
npx wrangler secret put MAX_ACCOUNTS      # how many accounts may exist
npx wrangler secret put USAGE_SECRET      # optional; without it /api/usage answers 204
```

The operator view needs its own three (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
`SESSION_SECRET`, plus the optional `VAULT_ADMIN_SECRET`); `admin/README.md` has the runbook.

Workers Builds connects both Workers to the same repository: `bookmarks` with root `/`, and
`bookmarks-admin` with root `admin`. Each runs `npx wrangler deploy`, and the app's `[build]`
command runs the guard and the suite before anything is uploaded.

### Run it on this machine

One computer and all its browser profiles can share one vault, with the app and its server both
local: `npm run local` serves `http://127.0.0.1:8787` from `.wrangler/local-state`, sync on, no
invite code. That mode is a loopback request plus `LOCAL=true` — never a deploy value — and the
guide at <https://bookmarks.332321.xyz/docs/local> covers the first vault, the second profile, a
sealed backup from the hosted service, and the local extension build.

## Development

```sh
npm install
npm test          # node --test tests/*.test.mjs
npm run check     # guards over public/
npm run dev       # wrangler dev, then open the printed URL
npm run extension:dev   # a local-vault copy of the extension in dist/extension-dev
```

`npm run extension:dev` exists because the shipped manifest deliberately has no bridge for
`127.0.0.1`; the development copy adds that one match, and nothing else.

`npm run dev` runs the same invite-only code as a deploy. A local vault is created without a
server; to exercise hosted sync on the laptop, mint a code from the operator view first.

A merged commit on `main` is a release: Workers Builds is connected to this repository, so a
merge to `main` builds and deploys. The `[build]` command in `wrangler.toml` runs
`npm run check && npm test` inside that build, so a merge cannot upload a tree the guard or the
suite refuses; CI takes the same dry-run path rather than a second one. A manual `wrangler deploy`
is break-glass only; prove what is live with

```sh
curl -s https://bookmarks.332321.xyz/api/health   # {"ok":true,"version":"0.1.0"}
```

If a merge does not appear live within five minutes, check the build in the Cloudflare dashboard
before doing anything else — a hand deploy is not the first response to a slow build.

A branch build only uploads a preview version; it never takes production traffic.

## Turning on sync

The server stores one sealed blob per account and an account record of dates, plan, size, the
sessions signed in on each device, and how the account was admitted; it cannot read the blob. There is
no signup form and no provisioning step: the first sync that names an account creates it, first
write wins, from the same phrase-derived secrets the login uses. A session names the kind of client
(phone, computer or unknown) and, when the request knows it, a coarse description of the device — the
operating system, the browser family and the country the sign-in came from. The user agent is read to
derive that and then dropped; no IP address is stored. The place list in Settings shows the description
with the first and last time each place was used, and ends any of them.

Open the app, create a vault (or unlock one), then Settings → **Sync** → **Sync: off**. The first run creates
the account and pushes this device's vault. A device that already holds a vault merges what the
server has; a device that holds nothing is asked whether to load the server's copy, and loading
turns sync on and brings the bookmarks across. If the server cannot be asked — offline, or the
sign-in limiter refusing — the device stays local and says so, rather than opening an empty list
with no explanation.

Creation always asks for an invite code. A code opens one account and is spent doing it; a
refused, used or expired code each reads as its own sentence, and the code is not kept. An
account that already exists is never asked for one — the code is for the creation that opens the
account, and a reinstall or a second device signs in instead.

A bookmark is a marker — its address, name, category, pin or colour — and stores no count at all. Every count the
vault shows is computed from the visit log: the extension's rows in this browser, the rows this page wrote when it
was opened, and the pre-visit aggregate rows (one per address, an address and a count) kept as "earlier visits".
An older vault document that still carried its counts on the record (`uses`, `clickCount`, `openCount`) opens
through a migration sheet: it names what will move, asks for a sealed or plain backup carrying the whole browser
profile, verifies the saved file against the vault and collected history, then writes the counts as per-source
earlier-visit rows and folds any old visit database, checking the write before saving the cleaned document. The
record becomes a marker and the counts show beside new visits; a failed step leaves the vault and the old rows as
they were and offers Try again or Start fresh from the backup. A server copy written by an older build is kept the
same way and shows a one-time notice telling the person to update any browser still signed in to the vault. A
bookmark's own sheet says how many visits its address has and when it was last seen, derived from those rows.

With sync on, visits travel too, and only as sealed chunks. The page groups unsent visits into chunks of at most
fifty (`{url, visitedMs, profileId}` each), seals each chunk under the vault key with the account id as associated
data, and appends it to the account object; another device reads chunks after its cursor and folds them into its own
visit log. Earlier-count rows travel the same sealed pipe in their own marked chunks: two profiles' counts for one
address add, a repeated copy of one source keeps the larger number, and a count written before sources existed is
never added on top of the slots it covers. A chunk is immutable once stored: the server gives it a sequence number
and keeps it, and never sees an address, a visit or a count — only the ciphertext, its length and when it arrived.
The log itself stays on the device that wrote it; turning sync off leaves it exactly as it is.

Both backups carry the collected history of the browser profile beside the vault: the page's visit log, its earlier
counted rows and the extension's buffer. The sealed format seals that history in its own box under the same
phrase-derived key, with its own associated data; the plain format writes it beside the document, readable like the
rest of the file. Restoring either one merges the history into this device's stores as well as merging the vault, so
a row already held is not doubled and a backup taken before a visit cannot erase that visit. A device that holds no
vault simply gets the backup.

Creation is invite-only and bounded: one Registry object caps how many accounts may exist, and a
code is what lets one more be created. The cap falls back to 50 in `src/registry.js` when no deploy
value is set. A code opens one account and is spent doing it, and a test vault that has left releases
its slot for the next person. `npm run check` refuses a deploy whose cap is below eleven seats, so a
one-account server cannot ship by accident. A cap saved from the operator page outranks the deploy
value and survives a deploy, so the rehearsal checks the effective cap there first; setting it to
zero on that page clears the saved value and lets the deploy decide again. A value that is present
but not a whole number is not a fallback: it refuses new accounts with
`500 {"error":"cap_unreadable"}` while the server keeps answering reads. At the cap the server
answers `429 {error:"full"}`. Hosted sync is invite-only during this test, and no one is charged for
it.

## What is free and what is paid

The local vault is free for everyone, forever. There is no account to hold it, no trial, no
subscription and no expiry: adding, editing, searching, importing and exporting all work with no
network, and the bookmark list is never deleted because time passed. Self-hosting this Worker is
free as well; the code is AGPL-3.0-or-later.

Hosted sync is the paid part of the service, and it is not finished. It keeps one sealed copy per
account on this server, so a device that holds nothing can load it after entering the phrase.
Today a few testers are invited and nobody pays; when it opens, a subscription buys the hosted copy
and the space it uses, not the vault.

| Admitted by | Hosted copy | Size |
|---|---|---|
| Invite code | kept while the account exists | 1,000,000 sealed characters |
| Paid plan (later) | kept while the account exists | 1,000,000 sealed characters |

Every account gets the same default hosted copy; there is no owner exception and no second
permission layer. A paid plan will be another way to be admitted, not a larger byte ceiling. The
operator can set one default for new accounts and override one account, between 100,000 and
3,000,000 sealed characters. The size is a limit on the hosted copy, never a period of time, and
nothing on the server becomes read-only.

Nothing on the server is deleted because time passed. An account is created only from a granted
invite, and a refused creation gives its slot back; once an account exists, its slot and its hosted
copy are kept until the person deletes the account or the operator ends it. There is no trial and
no idle expiry.

The limit is bytes, not bookmarks: the vault is sealed, and the server cannot read it. Sealed
blobs are padded to whole 1 KiB buckets before sealing, so the stored length names a size band —
the nearest kilobyte — rather than the exact number of entries, and an edit does not show as a
step until it crosses a bucket.

## Optional usage counts

The operator view can show aggregate usage from vaults that opt in. The ingestion endpoint stays
quiet until a secret is set on the public Worker:

```sh
npx wrangler secret put USAGE_SECRET        # at least 32 bytes
```

Without it, `/api/usage` answers 204 and the Usage section says it is not configured. The object
stores a keyed hash of a random installation id, the vault format, app version, bookmark range,
sync state, platform class, last-active day and aggregate country counts. It never stores an
account id, a phrase, a URL or a bookmark.

## Deleting an account and ending a sign-in

Settings has two actions about access. **Connected places** lists the account's signed-in
devices and can end one. **Delete account** removes the server copy and clears this device.

Ending a place is authorized by the caller's own session token and names the place by a public
id of eight random bytes; the token and its SHA-256 never leave the account object. The ended
token is refused on its next request. The account, the sealed vault and every other place are
untouched, and the last place may be ended — including the one making the request, in which case
the page locks and the phrase opens the account again.

Deleting needs the phrase as well as a session. The page asks for the phrase even on a device
that remembers its key, asks for a challenge, signs it, and sends the proof with the delete. A
wrong proof spends the nonce and is counted exactly as a failed sign-in, so deletion is not a
cheaper way to guess. The object removes its account record, the sealed vault and its history,
every session, both nonce keys, the attempt counters and the per-source failure keys; it
cancels the alarm and releases the Registry slot. A used code stops naming the account.

What stays is one key: the date. Login, the challenge, status and a second delete answer
`410 {"error":"account_deleted"}` — not `404 no_account`, which is the answer that tells a
client to create the account again. That tombstone makes the deletion stick against a device
that still holds the phrase and still has sync on: it is told what happened and does not
register a new account after a deletion. On a server that hands out codes, a creation that
presents a valid new code clears the tombstone and is the explicit way back; on a server
without codes only the operator's end-account route can clear it. The app does not offer that
recreation after a deletion: the same phrase names the same account id, and the phrase alone is
deliberately not enough. A new phrase is a new account, with its own code.

A sign-in recorded before the public id existed has no id, so the list offers no action for it;
it expires on its own. The operator's disabled switch refuses deletion as it refuses every
account route — the operator can end the account instead.

## Request limits

Each route class is counted per source, and a source that has spent a class's ceiling is
answered `429 {"error":"rate_limited"}` with a `retry-after` header and no other effect: no
storage write and no outbound fetch happens for it.

The counters live at the edge location that answers a request, so the ceiling applies per
location: a caller whose requests are answered by several locations can reach a multiple of it
within one window, and a caller kept on one location is held to the number exactly. The
counters are a brake on one source spending the service, not a quota.

| Class | Routes | Ceiling per source |
|---|---|---|
| Sign-in | `/account`, `/challenge`, `/login`, `/delete` | 10 per minute |
| Fetch | `/icon`, `/title` | 30 per ten seconds |
| Vault | `/vault`, `/visits`, `/sessions`, `/sessions/<id>`, `/logout` | 60 per minute |

Sign-in and fetch are the two classes that write storage or contact another host; the vault
class is the app's own traffic and is the most permissive of the three.

The source is the caller's address, counted as a SHA-256 digest by the limiter and never stored
raw. The counts are Cloudflare's rate limiting bindings (`[[ratelimits]]` in `wrangler.toml`),
so they are held per Cloudflare location and are approximate. `npm run check` fails when the
thresholds in that file and the `LIMITS` table in `src/index.js` disagree.

A challenge is valid for 60 seconds, and asking for one again during that time returns the same
nonce. A sign-in that is already in progress therefore completes whatever else arrives.

### Sign-in lockout

A wrong proof is counted against the source it came from, never against the account, so no one
who knows an account id can shut its owner out by failing five times. The creation proof is the
same check once the account exists — the record's own credential is what it is compared with —
so a wrong one there is counted the same way and is not a second, unthrottled place to try it.
The Worker keys the
caller's address to the account with HMAC-SHA-256, forwards only that digest, and replaces any
value the caller sent; the account object stores a second digest over that and the account.
Five wrong proofs from one source lock that source for **15 minutes** and nothing else —
another source, the owner's included, still signs in. A correct proof clears that source's
count at once, and a count older than fifteen minutes is forgotten.

One account remembers at most **64 sources**. A new source is admitted only by evicting the
oldest entry, so inventing sources cannot grow the record, and an evicted entry can only forget
failures: a lock lives inside its entry and nowhere else.

A distributed attempt is met by a whole-account counter that throttles rather than locks. Inside
a minute, the first **20** failures cost nothing — more than four sources can spend, since each
is locked at five. Each failure after that answers `429 {"error":"throttled"}` with a
`retry-after` that doubles from **1 second** and stops at **30 seconds**, and a correct proof
clears the counter. The wait is written at most thirty seconds ahead and is never a stored
deadline an attacker can extend, so the owner's worst case is a thirty-second retry, not a
lockout.

## Events

Observability is on for the Worker, and each refusal is written as one flat JSON object through
`console.log`, which is what it captures. Workers Logs extracts an object's fields, so the Query
Builder and Monitors can filter on `event`, `route` and `reason` directly instead of matching text
inside a message. A request that is served writes nothing, with one exception: deleting an account
writes `account_deleted`. So a record means something was refused, failed, or erased:

```json
{"event":"signin_failed","route":"signin","reason":"bad_proof","account":"9f2c1ab04d7e"}
```

| Field | Value |
|---|---|
| `event` | `signin_failed`, `signin_locked`, `create_refused`, `account_deleted`, `rate_limited`, `proxy_refused`, `server_error`, `object_error` |
| `route` | The class the route is counted as — `signin`, `fetch` or `vault` — or `api` when an exception surfaced before a class was known |
| `reason` | The code the refusing branch answered with: `bad_proof`, `challenge_expired`, `no_account`, `too_large`, `cap_full`, `invalid`, `mismatch`, `locked`, `throttled`, `over_limit`, `bad_host`, `blocked_host`, `bad_hash`, `timeout`, `fetch_failed`, `unhandled` |
| `account` | The first 12 hex characters of SHA-256(account id), present when the branch holds the account. The id itself is never written. |
| `source` | The first 12 hex characters of SHA-256 over the account-keyed source digest the Worker forwarded, present when the sign-in was counted against a source. Never an address. |
| `retry_after` | Whole seconds; on `rate_limited` and `signin_locked` only |
| `error` | One bounded line on `server_error` and `object_error`: the exception's name and message, with URLs, hostnames, addresses, long identifier-shaped runs and control characters replaced. Never a stack or a request body. |

The shape is defined once, in `src/events.js`, and `logEvent` is the only writer. It takes an
event name, a fixed reason code and at most an account id, and the id leaves only as that digest
prefix. The phrase, the auth secret, a proof, a nonce, a session token, a sealed blob, a
hostname and the caller's address are not fields and never appear; the rate limiter keys on a
digest of its own and never passes it here.

The account object writes `signin_failed`, `signin_locked`, `create_refused`, `object_error`
and the one served line, `account_deleted`. The Worker writes `rate_limited`, `proxy_refused`
and `server_error`. A failure crossing the object boundary therefore leaves two lines with the
same `route` and `account`: `object_error` from where the exception still exists, then
`server_error` from the Worker's 500. `tests/events.test.mjs` reads the records the way the
platform would — by capturing the console — and checks both the fields, that they are flat
primitives rather than a JSON string, and the absence of anything identifying.

Workers Issues is on for this Worker: it groups 5xx answers and uncaught exceptions and can notify
on the first occurrence. Log Monitors, set up in the Cloudflare dashboard, can alert on a threshold
of one of the fields above — for example `event = server_error`. Neither adds a field or a user
identifier to the record. The operator Worker keeps Issues, logs and traces off: its sign-in
callback URL carries a live code and state.

### Alerts

One notification rule turns a sustained set of wrong proofs into an operator signal:
`alerts/signin-failures.json`. It counts `signin_failed` where `reason = "bad_proof"` — the only
refusal recorded against a source — plus `signin_locked`, per account digest, five lines inside the
lockout's own fifteen minutes. The other `signin_failed` reasons (a slow challenge, an oversize
body, an unknown id) are not guesses and are not counted. `docs/alerts.md` says what the
notification can and cannot tell you: the account is end-to-end encrypted and the deployment holds
no address for anyone, so it reaches the operator, never the person whose vault it is. `npm run
check` refuses a deploy where the rule and the events `src/` writes no longer agree.

## What the server can learn

The server cannot read a vault. Everything it stores about one is sealed bytes, a digest, a
number, a date, a size, or one of the two credentials that prove the phrase's holder without
opening it. This is the complete list: `npm run check` fails if `src/vault.js` or
`src/registry.js` stores a key this section does not name.

Inside the account object (one per account id):

| Stored key | What it holds |
|---|---|
| `account` | The account id; one credential — the public proof key for a phrase-derived account, or the auth secret for a legacy one; plan; units; how the slot was granted; `createdAt`, `lastSeenAt`, `paidUntil`; the operator's size override when one was set. |
| `vault` | The current sealed blob and the version it is bound to. |
| `visits:<seq>` | One sealed visit chunk: at most fifty visits, sealed in the browser, with its sequence number and arrival time. |
| `visits:head` | The latest visit-chunk sequence number and the time it arrived. |
| `session:<hash>` | One record per signed-in place, keyed by SHA-256 of its token: the random public session id, the client kind (phone, computer or unknown), `createdAt`, `lastSeenAt`, `expiresAt`. The token itself is never stored. |
| `nonce`, `create-nonce` | The one live challenge for a sign-in or a creation, with its expiry. Single-use, at most sixty seconds old. |
| `source:<digest>` | One entry per place that got a proof wrong: a digest keyed to the account, the failure count and its window. The address is never stored. |
| `attempts` | The whole-account throttle count and the moment its next wait ends. |
| `slot:<id>` | A marker, written only while a reserved slot is owed back to the Registry, with the time it was taken or the account deleted. |
| `deleted` | The tombstone date left after deletion, so a device still signed in is told the account was deleted rather than never created. |
| `removed` | The operator's removal note: the date and who ended the account. |
| `admin-disabled` | The operator's switch, with the reason and operator label when they were given. |
| `sync-paused` | The date sync was last turned off from a device. |
| `history:<version>` | An earlier sealed blob. No longer written — the current build keeps none (`HISTORY_LIMIT = 0`) — and this key only appears while an older build's copies are being cleaned up. |

Inside the Registry (one object for the whole service):

| Stored key | What it holds |
|---|---|
| `settings` | The cap the operator set, and the default size for new accounts, when they differ from the deploy's. |
| `invites` | The SHA-256 of each invite code, its expiry, whether it was spent and by which account. The code itself is never stored. |
| `accounts` | The account ids that hold a slot. |
| `released` | A bounded list of ids whose slot was given back, so a deleted id keeps answering `account_deleted` instead of `no_account`. |
| `audit` | The operator's actions: action, operator, the target's digest prefix, and when. Bounded. |

The optional usage counts are a separate object, described in their own section above; they hold
no account id, phrase, URL or bookmark.

Beyond those objects:

- The edge sees the caller's address, the request path and timing. The app's own limiter and
  sign-in lockout replace the address with a digest before anything is stored; Cloudflare's
  rate-limit counters stay at the edge, per location and approximate.
- Invocation logging is off (`invocation_logs = false`), so the account id in an `/a/<id>/` path
  is not written with each request. The event stream described above is the only line the Worker
  writes, and it carries digest prefixes, never an id or an address.
- The icon and title routes are the only place the Worker contacts a host a caller named. The
  host travels in a request header, the path carries only its SHA-256, and the Worker resolves
  the name through Cloudflare's DNS-over-HTTPS resolver before fetching a favicon or a page head.
  Those routes are not tied to an account, a session or a vault: the server learns that some
  caller asked about a host, not that the host is in anyone's list. The site and the resolver
  learn that this Worker asked about it, at that moment.

What never reaches the server: the phrase, the vault key, a bookmark's name, URL, tags, notes,
icon, colour or timestamps, the address or time of a visit in the clear, a session token, and the
plaintext of any sealed blob, visit chunk or invite code.

## Secrets

There is no owner account id. Every account is admitted by an invite, and the operator secret is
the only value that can disable or end one. It is a key, not a password prompt: while it is missing
or shorter than 32 bytes every operator action answers the same 401, and the comparison does not
reveal its length. Nothing in this repository is a credential. The vault
key is derived in the browser and never reaches the server; the auth secret it derives can log in
and cannot decrypt.

The id the server keeps a new account under is the SHA-256 of the phrase's public signing key, 64
lowercase hex characters, and a creation is accepted only under the id its key hashes to. An id
therefore commits to one key: someone who knows an id and nothing else cannot derive a phrase of
their own and install a key against it, because the id they have to name is the one their key
produces, and that is not a value they can choose. An account created before this rule commits to
nothing. Its 22-character id is a hash of the phrase, the server cannot recompute any public value
from it, and a record of that shape keeps the auth secret instead of a key — so a first claim on an
unused id of that shape is tied to no key, and a breach of such a record yields a credential that
can sign in. That is the residual risk, and it lasts as long as those ids are accepted. They keep
working: they sign in with the secret exactly as before, and the shape can only be created by
presenting a secret, never a key. Nothing migrates onto the new shape, because the id is the PBKDF2
salt and the associated data of the sealed blob, and an account renamed to a key-derived id could
not open the vault it already holds.

## Icons

The Worker fetches each icon from the site's own `/favicon.ico`, or from the
`<link rel="icon">` the page declares. Nothing is fetched on the page's own initiative: an icon
is asked for when the bookmark's own address is added, or from the Settings action that fills in
the icons a vault is missing, which sends one request per host. An import asks for none. The
image is downscaled to 32px in the browser and stored inside the sealed vault as a data URI.

The browser never contacts a bookmarked site; this Worker does, and the site learns only that
this Worker asked it for an icon, at that moment. The request names the host in a header, and the
URL path carries only its SHA-256. A site that cannot be reached, or that answers with something
that is not an image, simply keeps its lettered tile.

## Credits

The 20-word phrase is drawn from EFF's large word list, used under
[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/):
<https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt>. Older 13-word
phrases use EFF's short list: <https://www.eff.org/files/2016/09/08/eff_short_wordlist_1.txt>

## Licence

[AGPL-3.0-or-later](LICENSE).
