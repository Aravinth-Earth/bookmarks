# The data layer, from scratch

A proposal for an append-only, blind-server vault: full browsing memory locally, ciphertext only in the
cloud, and every grouping or rule applied when a person looks rather than when a visit is recorded.

This document is the result of fourteen research passes over the current stack and the alternatives
available in 2026. Each decision point has its own options table in the appendix. The body is the
proposal: what to build, in what order, and what it costs.

> **Status (2026-12-21):** research complete; this is a proposal, not an approved specification.
> Nothing has been implemented. Decisions taken after the draft are recorded below and in
> [`data-layer-2026-status.md`](./data-layer-2026-status.md).

## Decisions recorded 2026-12-21

These override the draft wherever they disagree with it.

- **No aggregation anywhere.** Capture, import and sync store one row per visit:
  `{url, visited_ms (UTC), profile_id, source}`. The site/host/segment recording rules leave the
  capture path; grouping is a read-time query only. Exclusions, pause and incognito stay.
- **Views.** The default view groups domain → subdomain → pages with counts. The list view keeps
  every visit and lets the person choose the rollup level. A new insights view reads the same rows
  (time of day, day, profile, site). Rollup level is a view preference, not a stored rule.
- **Scope stays local-only by default.** Sync is an invite-gated closed group with no codes issued;
  no published copy or privacy claim changes. Count cells are not part of the new design.
- **No data caps.** Collection, retention, import and sync rows are uncapped; transport batches
  (500 rows per push) are batching, not a limit. A unit quota is deferred until sync opens.
- **History import is per visit.** `chrome.history.search` lists addresses, then
  `chrome.history.getVisits` per address yields `{visitId, visitTime}`. Chunked, resumable,
  `visitId` is the idempotency key, run as a background job with progress. `HISTORY_MAX_ROWS`
  goes; the extension buffer moves from a `chrome.storage.local` map to an IndexedDB append log.
- **Legacy rows stay once.** Existing aggregated rows (`url`, `visits`, `lastSeenAt`) are kept as
  a one-time import marked `legacy: true`: count only, no fabricated timestamps, never expanded
  into visits.
- **Storage engine is open.** One engine-neutral API (`appendVisit`, `queryLevel`, `timeBuckets`,
  `rollups`); benchmark IndexedDB against SQLite-WASM/OPFS at 200k–1M synthetic visits before
  choosing; SQLite-WASM/OPFS in a worker is the working assumption.

## The constraint that decides everything

The server must not be able to read a row. Not the URL, not the visit time, not the profile id, not a
bookmark name. It may know only what transport requires: an opaque row key, a coarse kind, a server
sequence, the ciphertext length, and when the row arrived.

That single rule invalidates the current v2 envelope, which puts a millisecond clock in plaintext
`rev` (`src/rows.js:20`, `docs/sync-v2.md:63`). It also removes server-side last-write-wins, because
the server can no longer compare two writes by time. The replacement is:

- a random, opaque row key;
- a server-assigned `seq` for delivery order;
- an optional `expected_seq` for compare-and-swap on mutable rows;
- all merge decisions on the client, after decryption.

Local plaintext is allowed. The threat model is the server and the network, not the person's own
device. That makes the local database a normal SQLite file the page can query, and removes the
decrypt-on-every-render cost that the old sealed-IndexedDB design would have imposed.

## Decision summary

| # | Decision | Choice | Runner-up | Main risk |
|---|---|---|---|---|
| 1 | Local store and query | SQLite-WASM + OPFS in a worker | Dexie/IndexedDB | Safari OPFS gaps |
| 2 | Cloud store | Cloudflare Durable Object + SQLite, one per account | Turso/libSQL | 10 GB per object |
| 3 | Sync and conflict | Opaque append log + `seq` CAS; per-device bookmark rows | Lamport LWW | more bookmark rows |
| 4 | Encryption and keys | HKDF per-row subkeys + AES-256-GCM; Argon2id; device wrapping | XChaCha20-Poly1305 | KDF cost in WASM |
| 5 | Capture | Chrome/Edge MV3, Firefox port; mobile share later | local server bridge | MV3 worker death |
| 6 | Insights | SQLite rollups + SQL views; FTS5; optional sqlite-vec | DuckDB-WASM | rollup correctness |
| 7 | Retention and deletion | client key deletes + arrival-time backstop + account wipe | R2 segmented lifecycle | orphans after uninstall |
| 8 | Identity | sealed profile registry + HKDF ids + install nonce | device keypair fingerprint | cloned profiles |
| 9 | Realtime | DO WebSocket hibernation; SSE/poll fallback | SSE primary | proxy blocking |
| 10 | App shell | PWA now, Tauri 2 desktop, Capacitor mobile | Electron | three shells to maintain |
| 11 | Search | FTS5 + custom recency/frequency ranking | MiniSearch | CJK tokenisation |
| 12 | Ops | Workers Logs + Analytics Engine + Sentry, allowlisted | Grafana Cloud | accidental PII |
| 13 | Backup | recovery code + sealed snapshot + second device | user-owned R2 | recovery code loss |
| 14 | Migration | v3 envelope, dual-read, epoch, shadow write, fence | snapshot + replay | old-client writes |

## Architecture

```
┌──────────────── LOCAL — plaintext, full data ─────────────────┐
│                                                               │
│  extension buffer ──batch──► vault page ──► SQLite (OPFS)     │
│  {url, ts, eventId}          sealed with                   │
│  TTL 7d, ack-delete          HKDF + AES-GCM                │
│                                                               │
│  visits · bookmarks · profiles · rules · rollups · outbox     │
│  insights = SQL views + rollups + FTS5, re-run on append      │
└──────────────────────────────┬────────────────────────────────┘
                               │  500 rows / batch
                               ▼
┌──────────────── CLOUD — blind, per-account DO SQLite ─────────┐
│  rows(key, kind, seq, iv, ct, bytes, stored_ms)               │
│  row_state(seq)   usage(kind, bytes, count)                   │
│                                                               │
│  server sees: opaque key, kind, seq, length, arrival          │
│  server cannot read: URL, visit time, profile, name, rules    │
└──────────────────────────────┬────────────────────────────────┘
                               │  socket {seq} → /changes?since
                               ▼
                 other device: decrypt once → local SQLite
```

The local database is the product. The cloud is a relay and a backup of ciphertext. Losing the cloud
loses cross-device history; losing the device loses local history unless a backup exists.

## The row

| field | local | cloud | server-visible |
|---|---|---|---|
| key | event id / bookmark id + device | `base64url(HMAC(K_row, label))`, 43 chars | yes, opaque |
| kind | typed table | `visit` · `bookmark` · `profile` · `meta` | yes, coarse |
| seq | — | server monotonic per account | yes |
| expected_seq | — | optional, CAS for mutable rows | yes, a number |
| iv | — | 12 random bytes | yes |
| ct | plaintext columns | AES-256-GCM `{…}` | length only |
| stored_ms | — | arrival time, server clock | yes |
| payload | URL, ms, profile, name | sealed inside `ct` | no |

`rev` disappears. The old envelope used it as a clock; v3 uses `seq` for delivery and `expected_seq`
for optimistic concurrency. A retried batch carries the same `expected_seq`, so the server either
accepts it once or returns the current row.

## Local schema

```sql
PRAGMA journal_mode = WAL;

profiles(id TEXT PRIMARY KEY, label TEXT, created_ms INTEGER,
         install_nonce TEXT, status TEXT);

visits(id TEXT PRIMARY KEY,          -- random 128-bit, opaque once sealed
       url TEXT, host TEXT, site TEXT, path TEXT,
       visited_ms INTEGER,           -- UTC ms, the only clock that matters
       profile_id TEXT, source TEXT, private INTEGER);
CREATE INDEX visits_time ON visits(visited_ms);
CREATE INDEX visits_host_time ON visits(host, visited_ms);
CREATE INDEX visits_site_time ON visits(site, visited_ms);
CREATE INDEX visits_profile_time ON visits(profile_id, visited_ms);

bookmarks(id TEXT PRIMARY KEY, url TEXT, name TEXT,
          created_ms INTEGER, updated_ms INTEGER, deleted_ms INTEGER,
          pinned INTEGER, hide_label INTEGER, color TEXT);

rules(id TEXT PRIMARY KEY, scope TEXT, pattern TEXT, level TEXT,
      keep_rows INTEGER, created_ms INTEGER);

rollups(dim TEXT, bucket TEXT, profile_id TEXT, n INTEGER, last_ms INTEGER,
        PRIMARY KEY (dim, bucket, profile_id));

outbox(key TEXT PRIMARY KEY, kind TEXT, iv TEXT, ct TEXT,
       bytes INTEGER, expected_seq INTEGER, created_ms INTEGER);

meta(key TEXT PRIMARY KEY, value TEXT);
```

`visits` is append-only. `bookmarks` is the merged view the UI renders; the source rows live in
`outbox`/cloud as per-device records. `rollups` is derived, never synced, and rebuildable. `outbox`
is the only table that knows about the server.

## Cloud schema

```sql
CREATE TABLE rows (
  key        TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  seq        INTEGER NOT NULL UNIQUE,
  iv         TEXT NOT NULL,
  ct         TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  stored_ms  INTEGER NOT NULL
);
CREATE INDEX rows_kind_stored ON rows(kind, stored_ms);

CREATE TABLE row_state (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE usage (
  kind TEXT PRIMARY KEY, bytes INTEGER NOT NULL, count INTEGER NOT NULL
);
```

One table is enough. Visits have unique keys; bookmarks have one key per device; profiles and meta are
small. `usage` makes the cap check O(1) instead of `SUM(bytes)` on every push. `stored_ms` is the
server's arrival clock, used only for the retention backstop; it is not the visit time.

If visit volume ever dominates the change feed, split `visit` into its own table and union the feed.
Do not do that before the per-kind counters and indexes exist.

## Sync

### Visits

```
local insert visit(id, url, visited_ms, profile_id)
  → row key = HMAC(K_row, "visit:" + id)
  → seal {u, t, p, id} with a per-row key
  → outbox
  → POST /sync {since, rows[≤500]}
  → server assigns seq, stores ciphertext
  → ack removes outbox

other device:
  socket {type:"change", seq}
  → GET /changes?since=<its seq>
  → decrypt each row once
  → INSERT OR IGNORE into visits
  → advance since
```

A visit key is unique forever. A retry writes nothing new; the server returns the existing sequence.
No merge is needed, and no clock is compared.

### Bookmarks

Each device owns one row per bookmark:

```
key = HMAC(K_row, "bookmark:" + id + ":" + device)
payload = {id, url, name, updated_ms, lamport, deleted_ms}
```

The device writes its own row with `expected_seq`. If another tab or a clone wrote first, the server
returns the current row and the client merges by `(lamport, device)` and retries. The server never
compares times and never sees a name.

The UI merges per-device rows into one bookmark: highest `lamport`, tie by device, delete wins only
when its `lamport` is at least the highest edit. This is more rows than v2, but it removes the only
place where the old design required a server-readable clock.

### Concurrency without time

- Visits: no conflict by construction.
- Bookmarks: Lamport counter, sealed. `lamport = max(seen) + 1` on edit.
- Clone detection: `install_nonce` per browser profile. Same profile id with two live nonces raises a
  "moved or cloned?" prompt. A clone gets a new profile id and a fresh cursor.
- Clock skew affects display only. Ordering uses Lamport and server `seq`, never wall time.

## Encryption

```
passphrase (20 words)
  → Argon2id(salt = vault id, calibrated m/t/p)
  → MRK (random 256-bit, wrapped)
  → HKDF(MRK, "row:" + key + ":" + fmt) = K_row
  → AES-256-GCM(K_row, nonce, plaintext, AAD = key | kind | fmt | epoch)
```

- MRK is random, so changing the passphrase rewraps MRK and does not re-encrypt rows.
- Each device has a keypair; MRK is wrapped to each device. Revocation deletes the wrap; compromise
  rotates MRK.
- The profile UUID is inside the ciphertext. The server never sees it.
- Payloads are padded to 512 B / 1 KB / 2 KB buckets before sealing, so ciphertext length reveals a
  class, not an exact URL or title length.
- Sync batches are jittered and batched, so arrival time reveals a window, not a page load.
- Local plaintext is accepted. Optional SQLCipher or field encryption can be added later; it is not
  the primary boundary.

## Retention and deletion

The server cannot expire by visit time because it cannot read visit time. The design is therefore
layered:

| layer | mechanism | what it does |
|---|---|---|
| selective | client sends `{keys:[…]}` in batches of 500 | deletes a site, a date range, or one row |
| bookmarks | tombstone payload with a higher Lamport | hides on every device after merge |
| plan retention | server `stored_ms` TTL as a backstop | bounds abandoned accounts; arrival time, not visit time |
| account wipe | delete every row, rotate epoch, drop wrapped keys | "delete everything" |
| backups | crypto-shred old epoch keys; expire snapshots | limits resurrection |

Honest promise: "removed from the active store now, from the cloud after the delete batch is
processed, and from new devices after they sync. Encrypted remnants may survive in backups for the
backup window; the operator cannot read them." Do not promise instant bit-perfect erasure everywhere.

A device that is uninstalled before syncing a delete leaves rows the client can no longer name. The
arrival-time backstop and account wipe are the only covers; disclose that.

## Identity

```
profile_id = HKDF(MRK, "profile:" + counter)
install_nonce = random 128-bit, local only
```

The profile registry is a sealed `profile` row in the vault, so it survives a reinstall with the
phrase. The server sees neither id. Per-profile insights group by the decrypted id; sync cursors are
per `(profile_id, install_nonce)`.

A copied browser profile carries the same `profile_id` and `install_nonce`. On the second live nonce,
the app asks whether the profile moved or was cloned. Moved: replace the nonce. Cloned: mint a new
profile id and keep the old one read-only for audit.

Do not use an email, OAuth subject, OS device id, or server-assigned token as the profile id. Each is
either a direct identifier or a server-known linkage.

## Cost and limits

One sealed visit is ~250–400 chars; on disk with indexes ~400 B. At 600 visits/day, a heavy person
produces ~88 MB/year; five profiles ~440 MB/year. A 10 GB Durable Object holds decades of one
person's history, or a very long shared history.

| accounts | visits retained | ciphertext | DO SQLite/month |
|---|---|---|---|
| 1 | 1M | ~400 MB | within 5 GB included |
| 1k | 1 year medium (22 MB each) | ~22 GB | ~$3.4 storage |
| 10k | 1 year medium | ~220 GB | ~$43 storage |
| 10k | 1 year heavy | ~880 GB | ~$175 storage |

Requests and row operations are small at these volumes: a heavy account pushes twice a day, and a
change feed page is 500 rows. Storage is the bill. D1 would be 3.75× the storage price with no native
socket; R2 packed segments are the escape hatch only past ~8 GB per account.

## Build order

| phase | deliverable | gate |
|---|---|---|
| 0 | promise, consent, "since <date>" copy, this design | before code |
| 1 | local SQLite behind a flag; dual-read v2; shadow writes | one profile, no sync change |
| 2 | v3 envelope (`key/kind/seq/iv/ct/stored_ms`), epoch keyring, CAS | two devices, feature flag |
| 3 | visit append path; extension protocol v3; batch + ack-delete | capture works with sync off |
| 4 | cloud rows, change feed, socket/SSE, per-kind usage | two devices converge |
| 5 | retention, delete, export, account wipe, recovery kit | before sync is default |
| 6 | insights: rollups, SQL views, FTS5, per-profile filter | local only |
| 7 | PWA hardening; Tauri 2; mobile share; local server parity | after the core is stable |
| 8 | ops: allowlisted logger, Analytics Engine, Sentry | before public launch |

Do not ship visits before phase 2. The old envelope's clock is the thing being removed; writing visits
into it first would bake the leak in.

## Risks

| risk | mitigation |
|---|---|
| server still sees arrival, size, kind, batch timing | padding, batching, jitter; disclose residual |
| local plaintext is a bigger local attack surface | CSP, optional SQLCipher, export warning |
| per-device bookmark rows grow with devices | compact old device rows after tombstone quorum |
| v3 epoch breaks v2 clients | dual-read, shadow, write fence; old clients read-only |
| client-driven deletion orphans after uninstall | arrival backstop, account wipe, honest copy |
| SQLite-WASM/OPFS on Safari | Dexie fallback; test the target matrix |
| MV3 worker dies mid-capture | persist queue and dedupe keys; accept rare loss |
| scope creep into a different product | phase gates; no rule engine, no server analytics |

## Open decisions

1. **Cloud retention default.** One year for everyone, or unlimited for the founder accounts and one
   year later? Cost is small either way at this scale.
2. **Bookmark merge.** Per-device rows (blind, more rows) or a Lamport LWW row (fewer rows, leaks an
   edit counter)? The proposal uses per-device rows.
3. **Local encryption.** Plaintext SQLite (fast, accepted) or SQLCipher/field encryption at rest from
   day one?
4. **Realtime.** DO WebSocket hibernation (native, already in the code) or SSE (simpler proxies)?
   The proposal keeps WebSocket and adds SSE as a fallback.

## Appendix: options considered

The tables below are the research record. Scores are fit to this product, not general quality.
UNKNOWN marks a fact that could not be verified from a primary source in this pass.

### 1. Local storage and query

| option | pros | cons | fit |
|---|---|---|---|
| SQLite-WASM + OPFS | real SQL, indexes, disk-backed, official | worker + VFS setup; Safari gaps | 5 |
| wa-sqlite | pluggable VFS, IDB fallback, async | community VFS bugs, locking | 5 |
| Dexie | liveQuery, mature, small | no SQL, memory on large scans | 4 |
| raw IndexedDB | native, zero dependency | verbose, no SQL | 3 |
| idb | tiny promise wrapper | still IDB semantics | 3 |
| sql.js | simple, no headers | no persistence, RAM-bound | 3 |
| absurd-sql | SQL over IndexedDB | slow writes, largely stale | 2 |
| PGlite | Postgres SQL, extensions | ~3 MB, single connection | 4 |
| DuckDB-WASM | fast group-by, Parquet | OLAP, heavy, OPFS quirks | 3 |
| RxDB | reactive, replication adapters | heavy, adapter complexity | 3 |
| PouchDB | Couch replication | map/reduce, large bundle | 2 |
| TinyBase | tiny, reactive, persisters | RAM-bound at 1M rows | 2 |
| cr-sqlite | CRDT merge in SQLite | niche, WASM build | 3 |
| ElectricSQL local | PGlite + sync | service dependency | 3 |
| Triplit | built-in sync | server required, not SQL-first | 2 |
| localForage | simple KV | no queries | 1 |

**Pick:** SQLite-WASM in a worker over OPFS (`opfs-sahpool`), Dexie as the fallback when OPFS is
unavailable. The schema is the same either way; the SQLite file is the migration source of truth.

### 2. Cloud backend

| option | pros | cons | fit |
|---|---|---|---|
| CF Durable Objects + SQLite | per-account isolation, seq, feed, hibernating socket, cheap | 10 GB/object | 5 |
| Turso/libSQL | DB-per-tenant, SQLite semantics | no native socket, DB fleet ops | 4 |
| CF D1 | SQL, Time Travel, CF integration | 3.75× storage, no socket, 10 GB | 3 |
| CF R2 + Queues | cheapest bytes, lifecycle | no feed/order primitive | 2 |
| CF KV | simple | eventual, no ordering, write-priced | 1 |
| Hyperdrive + Postgres | familiar SQL | external DB cost/ops | 3 |
| Neon | serverless Postgres, branches | compute floor, no socket | 3 |
| Supabase | Postgres + realtime | project sprawl, cost | 3 |
| DynamoDB | per-partition order, Streams | 400 KB item, capacity modelling | 3 |
| S3 | cheap durable blobs | no feed/order | 2 |
| Firestore | realtime listeners | document limits, read cost | 3 |
| MongoDB Atlas | flexible docs, change streams | cluster cost | 2 |
| CockroachDB | distributed SQL, changefeeds | cost, complexity | 2 |
| Cosmos DB | partition order, change feed | RU cost, vendor | 3 |
| self-hosted Postgres/SQLite | full control | backups, HA, on-call | 3 |
| PartyKit | DO rooms with sockets | now Cloudflare, pricing flux | 4 |
| Convex | reactive backend | server executes functions; opaque fit weak | 3 |
| Firebase RTDB | realtime | storage/download pricing | 1 |

**Pick:** one Durable Object per account with SQLite, as today. It already gives the sequence, the
feed, the socket and tenant isolation. Keep the API storage-agnostic and treat Turso as the escape
hatch if 10 GB/object or Cloudflare pricing becomes a problem.

### 3. Sync and conflict

| option | pros | cons | fit |
|---|---|---|---|
| custom seq + client merge | blind server, idempotent, feed | merge logic is ours | 5 |
| LWW by opaque revision | simple | needs a total order; loses concurrent edits | 3 |
| Lamport clock | no wall clock, total order | leaks a counter if plaintext | 4 |
| HLC | causal-ish ordering | depends on clocks; can leak time | 3 |
| version vectors | detect concurrency | metadata grows with devices | 4 |
| dotted version vectors | precise per-key concurrency | subtle to implement | 4 |
| Automerge | causal merge, no clock | history/memory, doc granularity | 4 |
| Yjs | mature CRDT, fast | tombstones, not a database | 3 |
| Loro | causal, shallow snapshots | younger ecosystem | 4 |
| Diamond Types | text/list CRDT | text-only, WIP | 2 |
| Replicache/Zero | great DX | server sees queries/plaintext | 2 |
| ElectricSQL shapes | Postgres→client | server-side shapes, plaintext | 2 |
| PowerSync | SQLite sync | server-side buckets | 2 |
| Triplit | full-stack sync | server query evaluation | 2 |
| Jazz | relational local-first | server authority | 2 |
| RxDB replication | pluggable | checkpoints are server order | 3 |
| PouchDB/CouchDB | multi-master MVCC | rev trees, plaintext docs | 3 |
| SQLSync | SQLite + reducer | server reducer sees SQL | 2 |
| cr-sqlite | SQLite CRDT | plaintext changesets | 3 |
| Ditto | mesh CRDT | proprietary | 3 |

**Pick:** a custom opaque append log for visits, and per-device bookmark rows merged on the client by
a sealed Lamport counter. Do not put a CRDT under the high-volume visit stream; there is nothing to
merge. A CRDT becomes worth its cost only if bookmarks need rich concurrent editing later.

### 4. Encryption, keys and metadata

| option | pros | cons | fit |
|---|---|---|---|
| AES-256-GCM per row | native, fast, audited | nonce reuse is fatal | 5 |
| XChaCha20-Poly1305 | safer random nonces | not native, WASM library | 4 |
| HKDF per-row subkeys | scopes compromise, native | context must be unique | 5 |
| per-device keypairs + wrapping | multi-device, revocation | enrollment ceremony | 5 |
| MLS | group FS/PCS | overkill, immature browser libs | 2 |
| Signal protocol | proven messaging | wrong model for a row store | 1 |
| libsodium sealed boxes | simple, audited | no PQ, no FS | 3 |
| age | simple format, PQ recipient | file-oriented | 3 |
| Argon2id | memory-hard KDF | WASM cost, calibrate | 5 |
| scrypt | deployed, memory-hard | weaker tuning than Argon2id | 3 |
| PBKDF2 | native, ubiquitous | not memory-hard | 2 |
| WebAuthn PRF / passkeys | hardware-bound unlock | uneven support, no recovery alone | 4 |
| Shamir secret sharing | social recovery | share handling; easy to misuse | 2 |
| recovery code / paper key | operator-less recovery | loss/theft is total | 4 |
| cloud KMS envelope | rotation/audit | operator holds the key path | 1 |
| blind indexes | equality lookup | frequency leakage | 3 |
| deterministic encryption | dedupe | equality leakage on URLs | 2 |
| fixed-size padding | hides length class | storage overhead | 4 |
| searchable symmetric encryption | encrypted search | leakage, complexity | 2 |
| PQ hybrid (ML-KEM + X25519) | harvest-now protection | immature browser APIs | 4 |

**Pick:** Argon2id → random MRK → HKDF per row → AES-256-GCM, with MRK wrapped to each device. Add
fixed-size padding now, PQ hybrid for wrapping later, and no deterministic encryption. Local search is
plaintext FTS5, so no blind index is needed.

### 5. Capture

| option | pros | cons | fit |
|---|---|---|---|
| Chrome/Edge MV3 extension | broad desktop reach, SPA events | worker death, permission warning | 5 |
| Firefox WebExtension | reliable event page, Android | AMO review | 4 |
| Safari Web Extension | reaches Safari | no SPA history event, Xcode | 3 |
| history import (`chrome.history`) | no passive capture | post-hoc, no incognito | 2 |
| native messaging host | direct local DB, reliable | install + manifest | 3 |
| local HTTP proxy | all browsers | TLS break, root CA, hostile | 2 |
| local DNS logs | domains only | no paths, DoH bypass | 2 |
| OS screen-time APIs | foreground app | platform-specific, privacy | 2 |
| mobile share sheet | zero permission, manual | one URL at a time | 3 |
| bookmarklet | no install | manual, CSP blocks | 2 |
| userscript | matched sites | manager dependency | 2 |
| PWA service worker | own scope only | cannot see other sites | 1 |
| Tauri webview hooks | desktop app browsing | only in-app | 2 |
| Electron hooks | desktop app browsing | only in-app, heavy | 2 |
| local server + extension | capture + local write | localhost auth surface | 4 |
| headless/CDP | full control | debug mode, security risk | 2 |
| router/firewall logs | network-wide | domains only, admin | 1 |
| history-file parsing | post-hoc depth | locked files, full disk | 2 |

**Pick:** Chrome/Edge MV3 as the shipped collector, Firefox from the same code, mobile share sheet
later. The extension stays a plaintext buffer with a short TTL; the vault page seals and writes.

### 6. Insights and analytics

| option | pros | cons | fit |
|---|---|---|---|
| SQLite views + indexes | exact, ad-hoc, small | scans without rollups | 4 |
| materialized rollups | O(1) dashboards, incremental | correctness/migration burden | 5 |
| DuckDB-WASM | fast analytical SQL | heavy, COOP/COEP | 3 |
| PGlite | Postgres analytics | second WASM DB | 3 |
| ClickHouse | fast at scale | server plaintext | 1 |
| TimescaleDB | time-series | server plaintext | 1 |
| QuestDB | time-series | server plaintext | 1 |
| Druid | OLAP | server, heavy | 1 |
| Pinot | OLAP | server, heavy | 1 |
| Polars | fast dataframes | browser bundle uncertain | 2 |
| Pandas | familiar | Python, not browser | 1 |
| SQLite FTS5 | bundled text search | tokenisation limits | 4 |
| Meilisearch | great search | server, plaintext | 2 |
| Typesense | great search | server, plaintext | 2 |
| sqlite-vec | vectors beside rows | embedding cost | 4 |
| LanceDB | hybrid vector | no browser runtime | 2 |
| Chroma | vector | client/server | 2 |
| Qdrant | vector | server | 1 |
| pgvector via PGlite | vector + SQL | heavy | 3 |
| LLM summarisation | semantic | non-deterministic, privacy | 2 |
| precomputed cards | instant | rigid | 4 |
| worker streaming aggregates | live | complexity | 3 |

**Pick:** SQLite rollups updated in the same transaction as the visit insert, SQL views for the cards,
FTS5 for text, and sqlite-vec only for bookmarks and top-N URLs. No server analytics.

### 7. Retention, deletion and compaction

| option | pros | cons | fit |
|---|---|---|---|
| client key lists | selective, opaque | O(deleted) requests, orphans | 3 |
| opaque day bucket | one delete per day | leaks day cohorts | 2 |
| opaque site bucket | one delete per site | linkability per site | 3 |
| server arrival TTL | simple, no visit-time leak | arrival ≠ visit time | 4 |
| max rows/bytes | bounds abuse | evicts recent data | 2 |
| epoch reset | fast "forget before" | coarse, key ceremony | 3 |
| tombstone ranges | propagates as rows | compaction complexity | 3 |
| Merkle deletion proofs | auditable | very complex, low payoff | 2 |
| R2 segments + lifecycle | cheap TTL, low ops | not selective inside a segment | 4 |
| DO alarm sweep | server-enforced | backlog/cost | 3 |
| D1 Time Travel | ops recovery | resurrects deleted rows | 1 |
| backup rotation + crypto-shred | limits backup copies | key custody | 4 |
| VACUUM/compaction | physical removal | rewrite cost | 4 |
| encrypted TTL + client sweep | hides TTL | lost device never sweeps | 2 |
| account delete only | simple | fails selective expectation | 2 |
| signed delete capability | scoped auth | lost-device rows | 3 |

**Pick:** client key-list deletes for selective actions, an arrival-time TTL as the plan backstop,
`VACUUM` after large deletes, and crypto-shredding for backups. D1 Time Travel is not a deletion
mechanism.

### 8. Identity and profiles

| option | pros | cons | fit |
|---|---|---|---|
| random UUID in storage | frictionless | lost on wipe, clones share it | 3 |
| reuse device id | no new state | may be known elsewhere | 2 |
| HKDF label from vault | recoverable, deterministic | counter state must survive | 4 |
| per-device keypair fingerprint | revocation, proof | key backup ceremony | 4 |
| passkey credential id | familiar unlock | enumeration risk, sync semantics | 3 |
| WebAuthn PRF id | hardware-bound | uneven support, loss is fatal | 3 |
| sealed profile registry | recoverable, blind, revocable | registry merge | 5 |
| account id + counter | simple | direct linkage | 1 |
| anonymous credentials | unlinkable | complex issuance | 2 |
| DID (`did:key`, `did:web`) | portable | key/domain linkage | 2 |
| OAuth subject | easy | issuer linkage | 1 |
| email/account | easy | direct identifier | 1 |
| phrase only | least linkage | no per-profile insight | 2 |
| pairwise pseudonyms | unlinkable per context | mapping table | 4 |
| hardware attestation | clone-resistant | fingerprinting, availability | 2 |
| OS device id | stable | privacy-hostile | 1 |
| ULID/UUIDv7 | sortable | leaks creation time if exposed | 3 |
| server-assigned token | revocable | server knows the device | 2 |

**Pick:** a sealed `profile` registry row, `profile_id = HKDF(MRK, "profile:" + counter)`, plus a
local `install_nonce`. A clone is detected by two live nonces under one profile id.

### 9. Realtime transport

| option | pros | cons | fit |
|---|---|---|---|
| WebSocket (DO hibernation) | native, cheap idle, two-way | proxies can block | 5 |
| Server-Sent Events | plain HTTP, auto-reconnect | one-way, connection limits | 4 |
| long polling | universal | latency, wasted requests | 3 |
| short polling | simplest | battery, cost | 2 |
| WebTransport | HTTP/3, low latency | uneven support | 2 |
| HTTP/2 server push | — | removed from browsers | 1 |
| MQTT over WebSocket | mature fanout | broker dependency | 2 |
| gRPC streaming | typed | browser proxy complexity | 2 |
| PartyKit | DO rooms | now Cloudflare | 3 |
| Ably | managed, fallbacks | cost, vendor | 3 |
| Pusher | managed | cost | 2 |
| Supabase Realtime | managed | Postgres coupling | 2 |
| Firebase listeners | managed | pricing, vendor | 1 |
| NATS | fast fanout | infra | 2 |
| Kafka | durable stream | infra, overkill | 1 |
| Redis pub/sub | simple fanout | infra, no durability | 2 |
| WebRTC data channel | peer-to-peer | signalling, battery | 1 |
| Web Push | background mobile | permission, payload limits | 4 |
| Periodic Sync | background | Chromium-only, ~12 h | 2 |

**Pick:** DO WebSocket hibernation as primary; SSE as the restrictive-network fallback; polling last;
Web Push only for mobile background hints. The socket carries `seq`, never rows.

### 10. App shell and runtime

| option | pros | cons | fit |
|---|---|---|---|
| browser SPA | zero install, current stack | no filesystem/background | 4 |
| PWA | installable, offline, share target | eviction, iOS limits | 5 |
| Tauri 2 | small, native SQLite, signed | Rust, mobile maturity | 5 |
| Electron | mature ecosystem | heavy, security surface | 3 |
| Capacitor | TS mobile, SQLite plugins | desktop not first-class | 4 |
| Flutter | one codebase, native | Dart, rewrite | 3 |
| React Native/Expo | TS mobile | native modules | 3 |
| native Swift | best Apple integration | single platform | 2 |
| native Kotlin | best Android | single platform | 2 |
| .NET MAUI | C# cross-platform | ecosystem | 2 |
| extension only | best capture | no full app | 2 |
| local server + web UI | full filesystem | manual service, localhost auth | 4 |
| CLI + local server | automation | not consumer | 2 |
| WASI/WASM app | sandboxed | no ambient capture | 2 |
| Neutralino/Wails | small desktop | smaller ecosystem | 3 |

**Pick:** PWA now, Tauri 2 for desktop next, Capacitor for mobile later. The same TypeScript UI and
sync client runs in all three.

### 11. Search and rediscovery

| option | pros | cons | fit |
|---|---|---|---|
| SQLite FTS5 | disk-backed, BM25, bundled | tokenisation | 5 |
| FTS4 | older | no BM25 | 2 |
| Lunr | simple | rebuilds, heap at 1M | 2 |
| MiniSearch | small, fuzzy, incremental | in-memory | 4 |
| FlexSearch | fast, compact | custom ranking | 4 |
| Orama | BM25 + vector, small | in-memory | 4 |
| Meilisearch | excellent search | server plaintext | 2 |
| Typesense | excellent search | server plaintext | 2 |
| Elasticsearch | powerful | server, heavy | 1 |
| OpenSearch | powerful | server, heavy | 1 |
| Tantivy WASM | Rust BM25 | memory, bundle | 3 |
| sqlite-vec | vectors in SQLite | embedding cost | 4 |
| LanceDB | hybrid vector | no browser runtime | 2 |
| Chroma | vector | service | 2 |
| Qdrant | vector | service | 1 |
| pgvector via PGlite | SQL + vector | heavy | 3 |
| custom frequency/recency | exact product signal | not text recall | 5 |
| hybrid BM25 + vector | best recall | embedding pipeline | 5 |
| LLM re-ranking | semantic | battery, non-determinism | 2 |

**Pick:** FTS5 for text, a custom frequency/recency score for "visited often, never saved", and
sqlite-vec only for bookmarks and top-N URLs.

### 12. Ops and observability

| option | pros | cons | fit |
|---|---|---|---|
| Workers Logs | native, cheap, sampling | 7-day default | 5 |
| Analytics Engine | numeric counters, SQL | no alerting | 4 |
| Logpush | export to any sink | PII risk, destination cost | 3 |
| Sentry | best error grouping | event cost, PII config | 4 |
| OpenTelemetry + collector | portable | collector ops | 3 |
| Grafana Cloud | dashboards, alerts | usage pricing | 4 |
| Prometheus/Grafana self-host | control | on-call burden | 2 |
| Axiom | generous free logs | vendor | 4 |
| Baselime | — | absorbed by Cloudflare | 1 |
| Datadog | best-in-class | expensive | 3 |
| Honeycomb | trace-first | event pricing | 3 |
| New Relic | broad | pricing complexity | 3 |
| Better Stack | uptime + logs | low free retention | 4 |
| Highlight | OTel, self-host | maturity | 3 |
| Splunk | enterprise | cost/ops | 2 |
| Elastic/OpenSearch | search | cluster ops | 2 |
| UptimeRobot/Healthchecks | simple health | health only | 4 |
| custom AE + R2 | no PII by construction | build cost | 4 |

**Pick:** Workers Logs for the first pass, Analytics Engine for counters, Sentry for errors, and one
logger that accepts only an allowlisted schema. No URLs, ids or raw timestamps.

### 13. Backup and disaster recovery

| option | pros | cons | fit |
|---|---|---|---|
| age encrypted file | mature format, portable | browser lib needed | 4 |
| password ZIP | familiar | weak modes, tool variance | 2 |
| JSON + AES-GCM | native, verifiable | size, schema drift | 4 |
| SQLite dump + seal | relational, compact | schema coupling | 4 |
| CSV | portable | plaintext, lossy | 1 |
| QR/paper key only | durable key | no data | 2 |
| File System Access | user-chosen location | limited support | 3 |
| browser download | universal | lost in Downloads | 3 |
| WebDAV | user-owned, scheduled | server config | 3 |
| S3/R2 user bucket | durable, versioned | credentials, cost | 4 |
| Git repo | versioned | metadata churn, binary | 2 |
| IPFS | content-addressed | pinning, UX | 2 |
| cloud account export | convenient | single vendor | 4 |
| D1/R2 PITR | operator recovery | 7/30 days, not portable | 3 |
| second device replica | instant recovery | both devices can be lost | 4 |
| print/PDF | physical | plaintext risk | 1 |
| recovery code + sealed blob | survives passphrase loss | code loss is fatal | 5 |
| OS keychain | same-device convenience | not portable | 2 |

**Pick:** recovery code + sealed snapshot as the primary, a second device as the live replica, and an
optional user-owned R2 bucket. D1 PITR is operator recovery, never the user's backup.

### 14. Migration and versioning

| option | pros | cons | fit |
|---|---|---|---|
| envelope `v` + lazy migration | low friction, rollback | old writers drop fields | 4 |
| schema version in AAD | binds version to ciphertext | re-seal on read | 3 |
| epoch bump + new key | safe crypto change | full re-upload | 3 |
| dual-write | old/new coexist | divergence, double storage | 3 |
| dual-read adapter | safe rollout | adapter complexity | 5 |
| blue-green account | clean cut | split pointer, cost | 3 |
| export → transform → import | simple | downtime, user error | 2 |
| SQLite `user_version` | local only | no server rows | 2 |
| protobuf/MessagePack | compact evolution | field-number discipline | 3 |
| tolerant JSON | flexible | silent field loss | 3 |
| Avro registry | schema resolution | plaintext metadata | 2 |
| Cap'n Proto/FlatBuffers | zero-copy | browser tooling | 3 |
| CRDT schema evolution | causal | history growth, immature | 3 |
| per-account feature flags | gradual | flags are not migrations | 3 |
| server version gate | protects new rows | locks out offline users | 3 |
| snapshot + replay | testable | cost, log growth | 4 |
| tombstone + re-seal | physical cleanup | premature tombstone | 4 |
| shadow write validation | catches drift | shared normaliser bugs | 4 |

**Pick:** dual-read adapter + versioned envelope + epoch keyring + shadow writes + write fence. Old
clients become read-only; no fabricated timestamps; v1/v2 counts stay as legacy totals.

## Sources and confidence

The research passes used primary documentation for browser APIs, Cloudflare limits and pricing,
SQLite, Web Crypto, age, WebAuthn, and the local-first engines named above. Prices and limits were
checked on 2026-12-08; re-check before committing.

Marked UNKNOWN in the research: exact Safari OPFS/COOP support by version; SQLCipher in the official
WASM build; WebAuthn PRF coverage by platform; browser-native ML-KEM availability; LanceDB browser
runtime; Tauri mobile store-review maturity; and the true 1M-row browser benchmarks for JS search
engines. Treat those as tests to run, not facts to assume.
