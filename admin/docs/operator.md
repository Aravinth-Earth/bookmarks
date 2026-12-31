# Operator guide

This is the runbook for `admin.332321.xyz`, the private page in this repository. It is for the
one person who runs the invite test: minting codes, watching the cap, and disabling or ending an
account. It is not a user guide for the app.

The page reads and writes the public `bookmarks` Worker's Durable Objects through bindings. It
holds no data of its own, has no database, and stores nothing in the browser.

## 1. Sign-in and the secrets

Access is a GitHub sign-in gate inside the Worker, followed by one check of the login name. Four
values must exist for the page to open — the three secrets below and one var — and one more
secret, shared with the app Worker, enables the write actions.

| Value | Where | What it does |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | `bookmarks-admin` secret | OAuth app id, sent to GitHub |
| `GITHUB_CLIENT_SECRET` | `bookmarks-admin` secret | exchanged for the token at `/auth/callback` |
| `SESSION_SECRET` | `bookmarks-admin` secret | signs the `__Host-admin` session cookie and derives the form token |
| `ALLOWED_LOGIN` | `[vars]` in `wrangler.toml` | the only GitHub login accepted, case-insensitive |
| `VAULT_ADMIN_SECRET` | `bookmarks-admin` secret | sent as `x-admin-secret` on disable, enable and end |
| `ADMIN_SECRET` | `bookmarks` secret | must equal `VAULT_ADMIN_SECRET`; the Vault checks it |

`VAULT_ADMIN_SECRET` and `ADMIN_SECRET` are one value in two places. Set them with
`cf workers secrets update` (see the README); no secret is ever in this repository.

### What breaks without each one

- **Any of the three sign-in secrets missing or empty** — every path on `admin.332321.xyz`
  answers `503` with one plain sentence, before any Durable Object is read. This is the state a
  fresh deploy starts in, so a merge that lands before the secrets are set exposes nothing.
- **Wrong `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`** — the gate still renders, but the callback
  answers `403` "The sign-in was refused." The callback URL in the GitHub app must be exactly
  `https://admin.332321.xyz/auth/callback`.
- **Rotated or changed `SESSION_SECRET`** — every issued cookie stops verifying and the operator
  is sent back to `/auth`. That is the intended way to sign out every session at once. Changing
  it also invalidates every open form, which then answers "That form expired".
- **`ALLOWED_LOGIN` empty, misspelt or a different account** — the sign-in succeeds at GitHub and
  is then refused with `403` "This account may not use the operator view."
- **`VAULT_ADMIN_SECRET` missing** — reads still work, but the page shows a banner ("Operator
  actions are not configured") and the action forms are not drawn. A hand-made post answers
  `503` and no Vault is touched.
- **`VAULT_ADMIN_SECRET` and `ADMIN_SECRET` different** — the page looks armed but every action
  fails at the Vault (it checks the header itself); the result page says the account was not
  disabled/enabled/ended and nothing changes. Fix the pair, do not retry.

Every write is a form post with a per-session CSRF token derived from the signed cookie and
`SESSION_SECRET`. The cookie is `HttpOnly`, `SameSite=Lax` and `Secure`; a post from another
origin carries neither. A missing or stale token answers `403` "That form expired" and reloading
the page fixes it.

## 2. The cap

The cap is the number of accounts this server will host. It is set in **Sync enrolment** and is
stored in the Registry.

- Each account uses one slot, and **each live invite code also holds one**, so a code you have
  not handed out still occupies the room it promises.
- Lowering the cap refuses the *next* account. It deletes nothing and does not disable anyone
  already enrolled.
- Raising it makes room for more accounts or more codes.
- A refusal at the cap is what the app shows as "No room for a new account", with
  `aravinth@332321.xyz` as the address to write to. A vault that is already local keeps working.
- The page shows `N of M slots used` in the header and in the note above the table, plus how
  many codes are live; if those disagree with what you expected, check for live codes first.

## 2b. Cloud copy size

The **Access** form holds two numbers:

- **Accounts allowed** is the seat cap.
- **New account cloud limit** is the default sealed-copy size for accounts created after the
  change. Existing accounts keep the size they already have.

The account detail page has its own **Cloud copy limit** field. It takes effect on the next write
and never deletes anything. A limit smaller than the copy already holds refuses new writes until
the limit is raised or space is freed. A refused push names the limit and the local save.

## 3. Invite codes

Set **How many codes** (1–20) and **Days until each code expires** (1–90, default 7), then
**Generate codes**.

- **One code per person.** Hand each person a different code. A code is spent by the first
  account it creates and cannot be reused; being spent is what ends it, not the clock.
- **Seven days is the default expiry.** A code that is not used by then dies on its own. It is
  not extended by being viewed.
- **The code is shown once.** After you leave the "N codes" page it exists only as a digest
  prefix in the table; the plaintext is not stored anywhere and cannot be recovered. If it is
  lost, revoke it and mint another — that is why one code per person matters.
- **Revoke** cancels a live code immediately and frees its slot. Used and expired codes stay in
  the table as a record and have no action.
- The table's **Code** column is a digest prefix, not the code. It is the same prefix for the
  same code each time, so you can match a code to a person without the page knowing the code.
- If nothing was made, the page says "Nothing was made" and why: usually every slot is held by an
  account or a live code.

## 4. Disable vs end an account

The operator does not know who an account belongs to: an account id is a hash of the phrase, so
this is a per-account switch, never a person-level ban. Two actions exist, and they are not two
strengths of the same thing.

### Disable (reversible)

Use it to stop the server from hosting and syncing an account while leaving the door open.

- The server refuses the server copy: sync, save and every account route answer
  `403 account_disabled`.
- The person's app announces: *"This vault has been disabled by the administrator. Sync is off.
  Contact aravinth@332321.xyz. The local vault still works on this device."* and leaves its sync
  status on `Vault disabled`. It asks the server for that state at unlock, so the sentence
  appears without waiting for a sync.
- **The local vault still opens on a device that already has it.** Local unlock, reading and
  editing all keep working; the change simply never reaches the server.
- **New devices cannot load it.** Loading on a fresh device needs the server copy.
- The slot stays used, the account record stays, and the session records stay.
- **Enable** removes the switch. Everything that was refused works again, with the data that was
  already on the server. Nothing is lost by a disable/enable round trip.

What disable **cannot** take back:

- the data already on the person's device, or any export, print or copy they made;
- the phrase itself — the person still holds the only key;
- a new account made from the same phrase later, once a slot is free and a code is available;
- anything about *who* they are: the page only ever has a fingerprint.

Disable is therefore a hosting decision, not a recall and not a ban. Write the reason in the
form; it is kept with the switch and shown under the fingerprint in the table.

### Enable

Enable appears only on a row that is disabled. It deletes the switch. There is no confirmation
step because it is the safe direction.

### End (irreversible)

Use it to close an account for good and free its slot — the operator half of deletion.

- Deletes every key of that account's object: the account record, the vault, the sessions, the
  disable switch.
- Releases the Registry slot, so the cap drops by one used slot.
- **There is no tombstone.** This is a removal, not a ban: the same phrase could create a fresh,
  empty account later, while there is room. If the phrase must not come back, **disable instead**
  of ending.
- The person's local copy is not touched. Their next sync fails because the account is gone.
- It cannot be undone and there is no export. Type `DELETE` to confirm; anything else is refused
  before the Vault is called.
- A second submit is a no-op, so a double click cannot fail halfway.

### Choosing

| You want to… | Do this |
| --- | --- |
| stop the server hosting and syncing, keep the door open | **Disable** |
| stop one person using the server for the rest of the test | **Disable**, and leave it |
| free a slot, close the account for good | **End** |
| let a disabled account back in | **Enable** |
| make the same phrase start over with nothing | **End**, then a new code — but only if you accept that it can return |

## 5. Support address

The disabled message the person sees names **aravinth@332321.xyz**:

> This vault has been disabled by the administrator. Sync is off. Contact aravinth@332321.xyz.
> The local vault still works on this device.

It is a status message in the app, plain text rather than a link. The cap-refusal message on the
same app links the same address as `mailto:aravinth@332321.xyz`, and so does the footer of this
page. It is the only contact channel the app names. Answer from that address, because it is the
one the person was told to write to.

## 6. What the page can and cannot see

A row is named by its **fingerprint**: the first six hex characters of the SHA-256 of the account
id. Six characters is enough to tell rows apart and to match a row to a report from a person; it
is not reversible and not enough to reconstruct the id. The full account id appears only in the
hidden field of that row's own action forms, and never in the JSON at `/api/summary`.

The page can see, per account:

- how it was admitted (`invite code`, `paid`, or a dash);
- size used against the size cap, in characters, and the percentage;
- the number of **live places** (unexpired sessions), not the number ever created;
- first setup (the object's `createdAt`), last sign-in (`lastSeenAt`, moved on login and on every
  save), and the vault's `updatedAt` as a fallback;
- the vault version number;
- whether the disable switch is on, when, and the reason you wrote.

It **cannot** see, and does not ask for:

- any bookmark, URL, title, tag, note or icon;
- the phrase, the auth secret, any session token or cookie;
- the sealed blob, the encryption keys, or the plaintext of anything;
- the person's name, email or GitHub login;
- a full account id in the summary, or any account id for an account the Registry does not list.

`GET /admin-stats` on a Vault answers counters and dates only. Nothing on this page decrypts,
indexes or stores vault content. There is no audit log beyond the `by` and `reason` written on a
disable record.

The v2 fields are metadata only: `protocol`, `blob` / `blobRetiredAt`, `rows` (count, bytes and
head), `places` (total, active, signed-in, v1 and v2), and `traffic` (today's reads, writes,
conflicts and throttles). The request figure is a lower bound from the account objects;
unauthenticated traffic and the Worker's own static replies never reach an object and are not in
it.

## 7. Reading the page

- **Header**: slots used, how many rows answered, when the page was generated, and that all
  times are IST (`YYYY-MM-DD HH:MM`). The zone is stated once and never changes.
- **Counters**: slots used, disabled accounts, accounts on v2, live places, rows, requests today
  and allocated against total cap.
- **Request strip**: today's account-summed requests against the 100,000 free daily allowance,
  with reads, writes and 409/429 beside it, and the 70%/90% alert threshold named. The number is
  a lower bound; the line under it says so.
- **Banners**: whether invites are required; whether operator actions are configured; and, if
  any object refused, how many rows are missing from the totals.
- **Filters**: by state (all / active / disabled) and by fingerprint prefix. "showing N of M"
  says what the filter did. **Reset** clears both.
- **Table**: one row per account, headed by its fingerprint. It states the protocol (v1/v2),
  places active now and signed in, their protocol split, row count and bytes, the cap meter and
  what is allocated, today's reads/writes and 409/429, the cloud copy's state and whether the
  blob is kept or retired, and the last sign-in. A disabled row shows the time and reason under the
  fingerprint, and offers **Enable** and **End**. An active row offers **Disable…** and **End…**,
  each behind a disclosure so a stray click cannot act. An unreachable object keeps its row,
  marked unavailable with the HTTP status, so a gap is visible instead of silently missing.
- **Notices**: after an action the page returns with a notice at the top, marked as a status and
  focused, saying what happened. Nothing is hidden behind a success page you can navigate away
  from by accident.
- **Width**: at 1280 the account table fits its panel with no sideways scroll; below 48rem the
  rows become labelled cards, and any other table scrolls inside its own keyboard-reachable
  region, so the page itself never scrolls sideways.
- **No script**: the page is server-rendered HTML with `default-src 'none'`. There is nothing to
  block, and nothing on the page runs code.

## 8. Routine runbook

**Onboard one person**

1. Check the header: is a slot free? Remember a live code holds one.
2. **Invite codes** → how many `1`, days `7` → **Generate codes**.
3. Copy the one code from the "1 code" page and send it to that one person, privately. Never
   post it in a group.
4. The code disappears from the page when you leave it; the table keeps the digest prefix. If you
   lose the code before sending it, revoke the prefix and mint another.

**Stop someone misusing the server**

1. Find the row, by fingerprint from their report or by state `Active`.
2. **Disable…**, write a short reason ("spam reports, 15 Nov"), submit.
3. The notice confirms it; the row turns `disabled` and the card count goes up.
4. Tell them nothing is lost locally and that the address to write to is `aravinth@332321.xyz`.

**Let them back in**

1. Filter state `Disabled`, find the row, **Enable**. No confirmation, nothing lost.

**Free a slot**

1. Confirm the row is the one to close; ending is irreversible and has no export.
2. **End account…**, type `DELETE`, submit. The row goes and the slot count drops.
3. If the phrase must not come back, do not end: disable and leave it disabled.

**Change the cap**

1. **Sync enrolment**, set the number, **Save cap**. Lowering refuses the next account only.

## 9. Known gaps

- No audit log and no history of past actions; only the current disable record is stored.
- No bulk actions and no per-person view: the page cannot join two accounts to one person, by
  design.
- No undo for **End**. Disable is the reversible switch.
- A disable does not reach a device that is offline; it applies the next time that device talks
  to the server.
- The page cannot tell whether a person still has a local copy, so it cannot claim a copy was
  taken back.

## 10. Where the code is

- `src/index.js` — the sign-in gate, the page route, the form actions, the security headers.
- `src/page.js` — the summary reader, the page and its two result pages, the date formatter.
- `tests/` — `auth.test.mjs` (the gate), `summary.test.mjs` (the aggregation and the actions),
  `format.test.mjs` (the rendered page: captions, labels, scopes, empty states, width).
- `npm test` — the whole suite, no network and no credentials.
