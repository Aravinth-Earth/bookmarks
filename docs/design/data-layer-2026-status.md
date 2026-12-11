# Data layer research — work state

Updated: 2026-12-12
Status: **research complete; design draft; nothing implemented.**

This is the handoff for the data-layer redesign. The proposal is
[`data-layer-2026.md`](./data-layer-2026.md). It is a draft, not an approved specification.

## What exists

- `docs/design/data-layer-2026.md` — 708 lines, 6,672 words.
  - 14 decision tables, ~255 options, scored for fit.
  - Architecture, local schema, cloud schema, row envelope, sync protocol, encryption,
    retention, identity, cost, build order, risks, open decisions.
- This status file.

## Current worktree

| path | branch / commit | state |
|---|---|---|
| `src/gh/bookmarks` | `sync-v2/e2e-drift` @ `2143cd07` | active; untracked design doc |
| `src/gh/bookmarks-main` | detached `1e1a9ad9` (`origin/main`) | pre-sync-v2, no `src/rows.js` |
| `/tmp/opencode/wt/bookmarks` | `a11y/wcag22` @ `4bfe7428` | prunable |
| `/tmp/opencode/wt3/bookmarks` | `a11y/aaa-targets` @ `c47433e7` | prunable |
| `/tmp/opencode/wt4/bookmarks` | `a11y/aaa-palette` @ `7d4b4e33` | prunable |
| `/tmp/opencode/wt5/bookmarks-local` | `tmp/local-rebase` @ `c926dd81` | prunable |

Working tree at the time of writing:

- `.commandcode/` — pre-existing, untracked.
- `docs/design/data-layer-2026.md` — this research.
- `docs/design/data-layer-2026-status.md` — this file.

Nothing was committed during the research. The two design documents are now committed as
documentation only. No code, test, config or deploy file was changed.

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
- [ ] No implementation of `visit` rows, v3 envelope, CAS, local SQLite or rollups.
- [ ] No extension protocol v3; the bridge still exchanges aggregate snapshots only.
- [ ] No deletion/compaction path; the server still has no per-row delete route.
- [ ] No README, privacy page, consent or guard rewrite. ~20 published claims still say
      "local only", "never synced", "the page is not recorded", "nothing measures time".
- [ ] No tests, no e2e run, no deploy.
- [ ] Prices and limits are from 2026-12-08; re-check before committing.

## Open decisions

1. **Cloud retention default** — one year for everyone, or unlimited for the founder accounts and one
   year later?
2. **Bookmark merge** — per-device rows (blind, more rows) or Lamport LWW (fewer rows, leaks an edit
   counter)?
3. **Local encryption** — plaintext SQLite (fast, accepted) or SQLCipher/field encryption from day one?
4. **Realtime** — DO WebSocket hibernation (native, already in the code) or SSE (simpler proxies)?

## Unknowns to test, not assume

- Safari OPFS / COOP-COEP support by version.
- SQLCipher in the official SQLite WASM build.
- WebAuthn PRF coverage on the target platforms.
- Browser-native ML-KEM availability.
- LanceDB browser runtime status.
- Tauri 2 mobile store-review maturity.
- Real 1M-row browser benchmarks for JS search engines.

## If this is resumed

1. Refresh the model pool (`refresh-pool.sh`); the cache is from 2026-12-08.
2. Answer the four open decisions.
3. Write the phase-0 promise and consent copy before any code.
4. Spike the v3 envelope + local SQLite behind a flag; dual-read v2.
5. Re-check DO/D1/R2 prices and limits, then build the visit path.

## Session record

- Research run: 2026-12-08, pool checked 10:05 UTC.
- 14 free workers across `opencode-go/beam-contributor`, `opencode-go/iceman-contributor-free`,
  `opencode-go/subq-savant-1.4-free`, `commandcode/stealth/glyph-cluster:free`.
- Orchestration and synthesis: `opencode-go/deepseek-v4.1-flash`.
- Artifact written 2026-12-08; status written 2026-12-12.

The proposal is committed as documentation only. Implementation waits for the four decisions.
