# Sync v2 — the encrypted row model

The hosted copy is moving from one sealed document to independently sealed **rows**. The server
stores a row's pseudonymous key, its kind, its revision, its sequence and its ciphertext. It never
sees a URL, a name, a device label or a count, and it never merges content.

This document is the contract `public/records.js` implements. The server side reads the same
contract in phase 2.

## Rows

| kind       | one row per            | payload (sealed)                                    |
| ---------- | ---------------------- | --------------------------------------------------- |
| `bookmark` | bookmark               | id, URL, name, created/updated, tombstone, display fields |
| `count`    | bookmark × device      | id, device, the device's running total, the moment  |
| `device`   | device                 | device, first seen, last seen, optional label       |
| `meta`     | account (one row)      | preferences                                         |

A visit writes **one count cell for the device that saw it**. No other device writes that cell, so
a visit cannot conflict and the server never adds counts. A new bookmark writes one `bookmark` row
and one `count` row for the device that added it. A delete is a `bookmark` row with `deletedAt`;
the tombstone outlives the record for 180 days.

`meta` is the one concession to a document-shaped remainder: the preferences. They converge
last-write-wins. The activity log, bookmark icons, collected pictures and the icon-retry map stay
on the device; `documentForSeal` already stripped them, so the sealed copy never carried them.

## Keys

The phrase derives a master (PBKDF2 or Argon2id). Two sibling HKDF outputs come from it:

```text
K_enc = HKDF(master, salt, "bmk1:key:enc")   the AES-256-GCM vault key (existing)
K_row = HKDF(master, salt, "bmk1:key:row")   the row-key HMAC key (new)
```

The vault key is non-extractable and cannot be used as HMAC material, which is why the row key is
a sibling rather than an HMAC of the vault key. It is never sent to the server. It must be added to
the remembered-device record when the v2 client is wired, so an unlock from a remembered key can
still name rows.

A row key is:

```text
rowKey = base64url(HMAC-SHA256(K_row, label))

bookmark: "bookmark:" + id
count:    "count:" + id + ":" + device
device:   "device:" + device
meta:     "meta:document"
```

Ids and device ids are limited to letters, digits, hyphens and underscores, so the `:` separators
cannot be produced by an id. The server sees stable pseudonyms: the same bookmark keeps the same
key, a guessed URL cannot be tested without `K_row`, and two accounts with the same URL get
different keys.

## Revisions and sequences

`rev` is a client logical stamp, plaintext only so the server can compare it:

```text
rev = <milliseconds base36, 9 digits>-<sequence base36, 4 digits>-<nonce, 8 base64url chars>
```

Fixed widths make lexicographic order the same as numeric order. `nextRevision` never moves
backwards when the clock does: the moment is `max(now, last.at)`, the sequence rises inside one
millisecond, and the nonce is generated once per edit so a retry is the same revision.

`seq` is the server's monotonic per-account order. It is used by the change feed; it is not part
of the GCM associated data and carries no client meaning.

## Sealing

Each payload is sealed with AES-256-GCM under `K_enc`, with a fresh 12-byte IV. The associated data
is:

```text
bookmarks-row:1\n<kind>\n<rowKey>\n<rev>
```

The tag therefore binds the ciphertext to its key, kind and revision. Moving it to another row,
another kind or another revision fails to open. The server can reorder rows; it cannot relabel
them.

`openRow` checks the subject a second time after decryption: it recomputes `rowKeyFor` from the
decrypted id/device and refuses a row whose stored key names a different subject. That closes the
case where a server swaps two rows that share a revision.

Rows use the unpadded seal (`sealUnpadded`) rather than the document's 1 KiB envelope. A count cell
is a few hundred bytes; padding every one to a kilobyte would make the row store larger than the
blob it replaces.

## Merge rules

| case                         | rule                                                        |
| ---------------------------- | ----------------------------------------------------------- |
| bookmark metadata            | higher `rev` wins (LWW); equal revisions choose the larger key |
| tombstone vs edit            | higher `rev` wins; a later edit is a deliberate re-add      |
| count cell, same device      | the larger `n` wins; the higher `rev` is kept               |
| two devices, same bookmark   | separate cells; the total is the client's sum               |
| device row                   | higher `rev` wins                                           |
| meta row                     | higher `rev` wins                                           |

A count cell is monotonic for its own device. A retried cell with a lower revision, or a device
whose local counter went backwards, cannot lower the number the server already holds. The server
never sums; `totalCount` runs after decryption on the client.

## Server API

All routes sit on the account object under `/api/a/<accountId>/` and require the same
`Authorization: Bearer <session>` header as the v1 routes. The object answers `401 unauthorized`
without a session, `404 no_account` when the account is gone, and `410` for a deleted or removed
account.

### `POST /sync`

```json
{ "since": 42, "rows": [ { "v": 1, "kind": "count", "key": "...", "rev": "...", "iv": "...", "ct": "..." } ] }
```

The body is `application/json`, at most 4 MB and 500 rows. Each row is checked for shape only:
the server cannot open it. A key keeps the higher revision; every accepted row gets the next
sequence. The answer is:

```json
{ "seq": 108, "rows": [ ... ], "applied": 1, "protocol": "v2" }
```

`rows` is everything changed after `since`, plus the server's current row for any push it refused
as stale. A stale push therefore learns the winner in the same round trip. If `since` is ahead of
the head (a restored account), the answer carries `"reset": true` and the client hydrates from the
manifest.

### `GET /changes?since=<seq>&limit=<n>`

Returns `{ seq, rows, next, protocol }`, ordered by sequence. `limit` defaults to 200 and is capped
at 500. `next` is the sequence for the next page, or null when this page ended the feed. A row is
returned once with its latest content; the feed is the set of current rows whose last change is
after `since`, not an unbounded event log.

### `GET /manifest?limit=<n>&cursor=<key>`

Returns `{ seq, rows, next, protocol }`, ordered by key. A fresh place pages through it once to
build the vault; later refreshes use the change feed. `limit` defaults to 200 and is capped at 500.

### `GET /socket`

A WebSocket upgrade. The browser cannot set an `Authorization` header on a WebSocket, so the
session travels in the offered subprotocol:

```text
Sec-WebSocket-Protocol: bookmarks.v2, bearer.<session token>
```

The accepted socket is a Durable Object WebSocket Hibernation socket; it costs no duration while
idle. On connect it receives `{"type":"hello","seq":<head>}`, on an accepted write
`{"type":"change","seq":<head>}`, and a `{"type":"ping"}` is answered with
`{"type":"pong","seq":<head>}`. The page then fetches `/changes?since=<its seq>`; the socket
carries no rows.

### Storage and cap

Rows live in the account's SQLite-backed Durable Object:

```sql
rows(key TEXT PRIMARY KEY, kind, rev, seq INTEGER UNIQUE, iv, ct, bytes)
row_state(name TEXT PRIMARY KEY, value INTEGER)   -- seq
```

The byte cap is the same one the v1 blob uses. A batch that would pass it writes nothing and
answers `413 {"error":"quota","limit":…,"used":…}`. Deleting an account removes the rows with the
rest of the object's storage.

## Client

`public/row-store.js` keeps the sealed rows in IndexedDB `bookmarks-rows`: a `rows` store, a
`pending` store for rows not yet acknowledged and a `meta` store for the sequence. A copy of the
browser profile holds ciphertext; plaintext exists in the page while a vault is open.

`public/row-engine.js` is the adapter:

- `hydrate()` opens the stored rows with the vault key and rebuilds the v1 document shape;
- `capture(document)` diffs the document against the rows and seals only what changed — a click is
  one count cell, a rename is one bookmark row, a preference edit is one meta row;
- `applyServer(rows)` merges the server's rows with the same rules as the model and rebuilds the
  document;
- `document()` returns the shape the existing list and Settings render.

The v2 engine is opt-in per device: set `bookmarks-sync-protocol` to `v2` in localStorage and
reload. Without it, `v1` stays the default. The row-key HMAC is derived with the vault key and is
stored in the remembered-device record, so a remembered unlock can name rows; a record written
before rows existed asks for the phrase once.

The page opens one WebSocket per place and skips the visible-page poll while it is open. If the
socket cannot be made, the poll remains the fallback.

### Protocol and retirement

`GET /status` and the operator `admin-stats` answer `protocol` (`v1`/`v2`), `blob` and
`blobRetiredAt`; no content. A v2 request marks the current session and the account as v2. The v1
blob is deleted only when every live session reports v2 and the row table is not empty, so a place
that is still on v1 keeps the copy it knows how to read. Ending the old place in the Places sheet
is what lets the last report retire it. A later v1 `PUT /vault` recreates the blob; the next
all-v2 report retires it again.

The operator account table also reads metadata only: row count, row bytes and head, live places
in three states (active, signed in, and v1/v2), and today's counters per account (reads, writes,
conflicts, throttles), all summed as a lower bound. Unauthenticated traffic and the Worker's own
static replies never reach an account object, so the request figure is labelled as such rather
than as a platform total.

## Retention

A tombstone is a `bookmark` row with `deletedAt`. Clients hide the bookmark immediately and keep
the tombstone for `TOMBSTONE_DAYS` (180). Count cells for that bookmark are removed after the same
window. A device offline longer than the window can resurrect the bookmark; that is the deliberate
trade against a tombstone list that grows forever.

## What the server holds

```text
rows: key (43 chars), kind, rev, seq, iv, ct
```

It can count rows, see which kind moved and when, and page the feed. It cannot read a URL, a name,
a count, a device label or the preferences. Row length still leaks a little about the payload
size; that is accepted for the single-vault case and can be padded later if the shape itself
becomes the concern.

## Migration

A v1 client reads its sealed document, splits it into rows, and sends them once. The first v2
place reads the account's v1 blob, opens it with the phrase, merges it into the local document and
converts that; the old `clickCount` becomes one `legacy` count cell, while every `uses` slot keeps
its own cell. Two places converting the same blob therefore produce the same legacy cell instead
of counting the aggregate twice.

A fresh place with no local vault reads the manifest once; later refreshes use the change feed. The
v1 blob stays readable until every live session reports v2, then it is retired. If a rollback
recreates the blob with a v1 push, the next all-v2 report retires it again. See
[the rehearsal](sync-v2-rehearsal.md) for the live run and the rollback.

## Efficiency

| operation            | v1 (one blob)            | v2 (rows)                    |
| -------------------- | ------------------------ | ---------------------------- |
| idle client          | 76.7 KB every 10 s       | 0 (socket); one small read on a change |
| one visit            | whole-blob PUT           | one ~200–400 B cell          |
| one new bookmark     | whole-blob PUT           | one bookmark row + one cell  |
| conflicts            | 409 storm                | none for counts; rare LWW for metadata |
| local work per poll  | decrypt and merge all    | decrypt only the rows that moved |
