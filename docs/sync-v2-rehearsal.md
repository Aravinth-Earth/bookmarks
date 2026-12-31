# Sync v2 — rehearsal

One v1 account converted to rows, then used from two places, with a delete, an offline queue and
a rollback. This was a throwaway account on a local Worker; the owner's production account was not
contacted.

## Environment

```bash
npx wrangler dev --port 8789 --ip 127.0.0.1 \
  --persist-to /tmp/bookmarks-rehearsal --var E2E:true
```

`localhost:8789` and `127.0.0.1:8789` are different IndexedDB origins, so they are two places.
The local invite route minted one code for the account:

```bash
curl -X POST http://localhost:8789/api/e2e/invite
```

## What was run

1. **A v1 account.** Created a vault with the default (`v1`) engine, turned sync on, added
   `example.org` and opened it from the list. `GET /status` read `protocol:"v1"`, `blob:true`,
   and the server log showed the v1 `PUT /vault` copies.
2. **The switch.** Set `bookmarks-sync-protocol=v2` in localStorage, reloaded, unlocked with the
   phrase. The page read the v1 blob once, merged it into the local document, converted it to rows
   and pushed them in `/sync`. Local rows: bookmark, count, device, meta; queue empty. The account
   then read `protocol:"v2"`.
3. **Retirement.** The v1 session from before the reload was still a live place, so the blob was
   kept. The Places sheet showed two sessions; ending the older one and making one more v2 push
   retired it: `protocol:"v2"`, `blob:false`, `blobRetiredAt` set.
4. **A second place.** Opened `127.0.0.1:8789`, chose *Load from server* and unlocked with the same
   phrase. `GET /manifest` hydrated the bookmarks and counts.
5. **Live change.** On the second place added `example.com` and opened it. The first place's open
   socket received the change and showed `Second place · 1` without a reload.
6. **Delete.** Deleted `example.net` on the second place; the first place removed it.
7. **Offline queue.** Emulated offline on the second place, added `example.io`; the queue held one
   pending row and the page said the vault still works there. Restored the connection; the queue
   emptied, the page read `Synced`, and the first place later saw the bookmark.
8. **Rollback.** Set the first place back to `v1`, reloaded and unlocked. The v1 read of `/vault`
   returned 404 (the blob was retired), so the v1 path sealed the local document it had rebuilt
   from rows and wrote a new blob (`PUT /vault` 200). All three bookmarks and their counts were
   present (1, 1, 0); no count was lost. The account read `blob:true` again.

## Request counts

Raw counts across this one rehearsal (both places, all reloads), from the local Worker log. They
are a record of the run, not a benchmark.

| route | count |
| --- | --- |
| `PUT /vault` | 4 |
| `GET /vault` | 14 |
| `POST /sync` | 6 |
| `GET /changes` | 39 |
| `GET /manifest` | 1 |
| `GET /socket` (101) | 6 |
| `GET /status` | 9 |
| `POST /login` | 5 |
| `POST /challenge` | 10 |
| `GET /sessions` | 2 |
| `DELETE /sessions/<id>` | 1 |

The idle socket stayed open with no further feed reads; the visible-page poll is the fallback.

## Rollback

The blob is the rollback copy until every live place reports v2. Ending an old place in the Places
sheet is what lets the last report retire it. If the blob was already retired, the local document
(the one the row engine rebuilt) is still sealed on the device; switching the flag back to `v1`
seals it again and `PUT /vault` with `baseVersion:0` recreates the blob. Counts are the cells the
row engine summed, so they survive the round trip.

A real cutover still takes the sealed backup and a copy of the account record before the switch.
The rehearsal proves the data path; it is not a substitute for that backup.

## Production

The rehearsal used local Durable Objects under `/tmp/bookmarks-rehearsal`. The production account
was never named, signed in to, or written.
