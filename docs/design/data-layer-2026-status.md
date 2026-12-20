# Data layer research — work state

Updated: 2026-12-21
Status: **research complete; design draft with decisions recorded; nothing implemented.**

> **Local only.** This file and `data-layer-2026.md` are planning notes. They stay on the local
> branch and are never part of a PR to `main` or `dev`. A PR carries implementation only.

This is the handoff for the data-layer redesign. The proposal is
[`data-layer-2026.md`](./data-layer-2026.md). It is a draft, not an approved specification.

This file is the resumable work stack. It records the branch, the commit, the worktree, what is
done, what is open and where to start. Base commit for the research: `39d4d0af` on
`sync-v2/e2e-drift`.

## What exists

- `docs/design/data-layer-2026.md` — 708 lines, 6,672 words.
  - 14 decision tables, ~255 options, scored for fit.
  - Architecture, local schema, cloud schema, row envelope, sync protocol, encryption,
    retention, identity, cost, build order, risks, open decisions.
- This status file.

## Current worktree

| path | branch / commit | state |
|---|---|---|
| `src/gh/bookmarks` | `sync-v2/e2e-drift` @ `39d4d0af` | active; design docs committed |
| `src/gh/bookmarks-main` | detached `1e1a9ad9` (`origin/main`) | pre-sync-v2, no `src/rows.js` |
| `/tmp/opencode/wt/bookmarks` | `a11y/wcag22` @ `4bfe7428` | prunable |
| `/tmp/opencode/wt3/bookmarks` | `a11y/aaa-targets` @ `c47433e7` | prunable |
| `/tmp/opencode/wt4/bookmarks` | `a11y/aaa-palette` @ `7d4b4e33` | prunable |
| `/tmp/opencode/wt5/bookmarks-local` | `tmp/local-rebase` @ `c926dd81` | prunable |

Working tree at the time of writing:

- `.commandcode/` — pre-existing, untracked; not part of this work.
- Both design documents are tracked and committed.

No code, test, config or deploy file was changed.

## What is done

- [x] Mapped the current pipeline: extension buffer → aggregate rows → vault read-time fold → v2 sealed rows.
- [x] Confirmed the v2 row model and its limits: 500 rows/push, 4 MB body, 3M-char cap, SQLite DO.
- [x] Confirmed there is **no** existing visit/event-row branch; `feat/local-server` is separate.
- [x] Researched 14 decision points against 2026 options.
- [x] Found the blocker: `rev` carries a plaintext millisecond clock, which violates the blind-server rule.
- [x] Replaced it with an opaque key + server `seq` + `expected_seq` CAS, and client-side merge.
- [x] Defined local SQLite schema, cloud `rows` schema, encryption, retention, identity and cost.
- [x] Wrote the phased build order and the risk list.

## What is not done

- [ ] The four open decisions are unresolved (below).
- [ ] No schema spike or prototype.
- [ ] No 200k–1M synthetic-visit benchmark (IndexedDB vs SQLite-WASM/OPFS).
- [ ] No implementation of `visit` rows, v3 envelope, CAS, local SQLite or rollups.
- [ ] No per-visit history import (`getVisits`, chunked, resumable) and no extension IndexedDB buffer.
- [ ] No view redesign: grouped default view, rollup control, insights view.
- [ ] No extension protocol v3; the bridge still exchanges aggregate snapshots only.
- [ ] No deletion/compaction path; the server still has no per-row delete route.
- [ ] No README, privacy page, consent or guard rewrite. ~20 published claims still say
      "local only", "never synced", "the page is not recorded", "nothing measures time".
- [ ] No tests, no e2e run, no deploy.
- [ ] Prices and limits are from 2026-12-08; re-check before committing.

## Decisions recorded 2026-12-21

Settled after the draft; these override it where they disagree:

- **No aggregation anywhere.** One row per visit: `{url, visited_ms (UTC), profile_id, source}`.
  The site/host/segment recording rules leave the capture path; grouping is read-time only.
  Exclusions, pause and incognito stay.
- **Views.** Default view groups domain → subdomain → pages with counts; list view keeps every
  visit with a user-chosen rollup level; new insights view over the same rows (time of day, day,
  profile, site). Level is a view preference, not a rule.
- **Scope.** Local-only by default stays. Sync is invite-gated with no codes issued; no published
  copy or privacy claim changes. Count cells leave the design.
- **No data caps.** Collection, retention, import and sync rows are uncapped. 500 rows/push is
  transport batching only. Unit quota deferred until sync opens.
- **History import is per visit.** `chrome.history.search` for the address list, then
  `chrome.history.getVisits` per address for `{visitId, visitTime}`. Chunked, resumable, `visitId`
  as idempotency key, background job with progress. `HISTORY_MAX_ROWS` goes. Extension buffer
  moves from the `chrome.storage.local` map to an IndexedDB append log.
- **Legacy rows.** Existing aggregated rows (`url`, `visits`, `lastSeenAt`) are kept once as a
  one-time import marked `legacy: true` — count only, no fabricated timestamps, never expanded.
- **Storage engine open.** Engine-neutral API (`appendVisit`, `queryLevel`, `timeBuckets`,
  `rollups`); benchmark IndexedDB vs SQLite-WASM/OPFS at 200k–1M synthetic visits before choosing.

## Open decisions

1. **Storage engine** — IndexedDB adapter vs SQLite-WASM/OPFS in a worker, decided by the
   benchmark above (working assumption: SQLite-WASM/OPFS).
2. **Cloud retention default** — one year for everyone, or unlimited for the founder accounts and one
   year later? (sync-side, deferred)
3. **Bookmark merge** — per-device rows (blind, more rows) or Lamport LWW (fewer rows, leaks an
   edit counter)? The proposal uses per-device rows.
4. **Local encryption** — plaintext SQLite (fast, accepted) or SQLCipher/field encryption at rest from
   day one?
5. **Realtime** — DO WebSocket hibernation (native, already in the code) or SSE (simpler proxies)?
   The proposal keeps WebSocket and adds SSE as a fallback.

## Unknowns to test, not assume

- Safari OPFS / COOP-COEP support by version.
- SQLCipher in the official SQLite WASM build.
- WebAuthn PRF coverage on the target platforms.
- Browser-native ML-KEM availability.
- LanceDB browser runtime status.
- Tauri 2 mobile store-review maturity.
- Real 1M-row browser benchmarks for JS search engines.

## Resume here

This file is the work stack. A resumer needs these two files plus the branch; nothing else is
required to understand where the work stopped.

Read in this order:

1. This file.
2. `data-layer-2026.md` — “The constraint that decides everything”, “Decision summary”,
   “Architecture”, “Open decisions”.
3. The option table for whichever decision is being reopened.

Then:

1. `git log -1` and confirm `sync-v2/e2e-drift` is at or after `39d4d0af`.
2. Refresh the model pool (`refresh-pool.sh`); the cache used for the research is from 2026-12-08.
3. Run the storage-engine benchmark; decisions 2–5 are sync-side and wait until sync opens.
4. Write the phase-0 promise and consent copy before any code.
5. Spike the v3 envelope + local store behind a flag; dual-read v2.
6. Re-check DO/D1/R2 prices and limits, then build the visit path.

Do not redo the research. The option tables and scores are the record; reopen only the decision
that changed.

## Session record

- Research run: 2026-12-08, pool checked 10:05 UTC.
- 14 free workers across `opencode-go/beam-contributor`, `opencode-go/iceman-contributor-free`,
  `opencode-go/subq-savant-1.4-free`, `commandcode/stealth/glyph-cluster:free`.
- Orchestration and synthesis: `opencode-go/deepseek-v4.1-flash`.
- Artifact written 2026-12-08; status written 2026-12-12.

The proposal is committed as documentation only. Implementation waits for the four decisions.
