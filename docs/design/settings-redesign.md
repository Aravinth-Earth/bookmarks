# Settings, from scratch

A proposal for the end-user settings surface. Research first, then three layouts, then a recommendation and a
migration that can stop after any step.

## What exists today

`#settings-view` is a **modal** (`.settings-modal`) holding one long scroll: a sticky row of chips that jump to
headings, then ~60 rows in six loose groups (Account, Appearance, Export, Import, Activity, Collected links, plus
sync and device rows further down).

What is wrong with it, in the order a person meets it:

1. **The chips are anchors pretending to be tabs.** They wrap, they scroll with the sheet, and the current one only
   marks where you clicked, not where you are. On a phone they are a two-line wall before the first setting.
2. **Nothing is findable by name.** "Where do I stop collecting one site?" means scrolling past Export, Import and
   Activity. No search, no grouping by task.
3. **Two different meanings share one list.** A toggle that changes what the extension does (collection, private
   windows) sits beside a rule list, a limit, and a destructive action ("Clear collected links") — all the same row
   shape, same weight.
4. **Consequences are invisible.** Moving a site to "one row per hostname" now *merges counts and forgets the pages*
   (0.2.10). Nothing on that row says so before it happens.
5. **Status is scattered prose.** "6 bookmarks · version 356 · sync on", the plan line, the storage line, and the
   last-synced line each live somewhere else.
6. **A modal for a page-sized job.** Deep links, back, and a reload all lose the place. The browser's back button
   leaves the app instead of the pane.
7. **Danger is inline.** "Clear collected links", "Remove icons", "Clear this device", "End session" are ordinary
   rows between ordinary rows.

## What current products do (2024–2026)

| product | shape | what is worth taking |
|---|---|---|
| **Linear** (Dec 2024 settings redesign) | left sidebar of sections, one pane each, no global Save | sections are pages, not anchors; each pane is short; changes apply at once |
| **macOS System Settings** (Sonoma/Sequoia) | sidebar + panes, grouped cards inside | a pane is one job; a card is one decision; advanced things live in a disclosure |
| **iOS Settings** | grouped inset list, drill-in on tap | on a phone, a list that pushes a sub-page beats horizontal tabs |
| **Material 3** | list–detail, 48 dp targets, large titles | one primary action per row; state survives rotation |
| **VS Code / Raycast** | one search field over every setting, results deep-link + highlight | search is the fastest path for anyone who knows the name |
| **Sidebar specs** (2025 teardowns) | 240–280 px expanded; drawer 80–85% of the viewport, max 360 px; 44–48 px touch rows | the exact numbers a hand-written CSS sheet needs |

Written guidance across UX sources converges on four rules: group by task, make headings scannable, add in-page
search once there is more than a handful of controls, and tuck advanced options behind a disclosure.

## Three layouts

### A — Sidebar and panes (master–detail), mobile drill-in

```
┌───────────────────────────────────────────────────────────────┐
│  Settings                                              Done    │
├───────────────────┬───────────────────────────────────────────┤
│  Vault            │  Sync                                     │
│  Appearance       │  Sealed copy on the server  · 5 KB / 160 KB│
│  Backup      ●    │  ┌───────────────────────────────────────┐│
│  Collected links  │  │ Sync                     [ on ]        ││
│  Sync             │  │ Sync now                    just now   ││
│  Activity         │  │ Places                20 · manage  ›   ││
│  This device      │  └───────────────────────────────────────┘│
│                   │  Advanced                                 │
│  Advanced     ›   │  ▸ Account id, invite code                │
└───────────────────┴───────────────────────────────────────────┘
  < 768 px: the left column is a list; a tap pushes the pane.
```

- Sidebar 248 px, sticky; pane content capped at ~64ch.
- One pane = one job; a pane holds 2–4 **cards**, a card holds 2–6 rows.
- A status strip under the pane title (`Sealed copy · 5 KB of 160 KB · synced 1 min ago`).
- Advanced rows in a `<details>` at the bottom of their own pane.
- Deep link: `#/settings/sync`; browser back returns to the settings list, not out of the app.
- Mobile (< 768 px): list → push; sticky back header; no chip row.

**Pros** short panes, findable sections, real back button, works at 200% zoom. **Cons** the most new structure;
needs the settings view to become a route rather than a modal. **Effort** medium–large.

### B — Search-first commands

```
┌──────────────────────────────────────────────┐
│ Settings                                     │
│ ⌕ [sync now________________________]          │
│                                              │
│  Sync now                       just now     │
│  Turn sync off                   [ on ]      │
│  Connected places              20  ›         │
│  ── Collected links ───────────────────────  │
│  Add a site rule                  ›          │
│  Clear collected links             ›         │
└──────────────────────────────────────────────┘
```

- One field over every label, synonym and description; results are the **controls themselves**, not links.
- Everything below the fold is the same as today, grouped.
- Keyboard: `/` focuses, ↑↓ moves, Enter acts, Esc clears.

**Pros** fastest for a known name; small step from today. **Cons** does not fix structure or the chip problem;
novices who do not know the word still scroll; ranking a control with a toggle inside a search result is fiddly to
make accessible. **Effort** small–medium.

### C — One page, cards, progressive disclosure

Keep the single scroll, but replace the chip row and loose rows with cards:

```
Vault            [ created · last activity · 5 KB of 160 KB ]
Appearance       [ text size ][ theme ]                    ▸ more
Backup           [ sealed ][ plain ][ HTML ]                ▸ import, icons
Collected links  [ on ][ 8 rules ][ limits ]                ▸ clear
Sync             [ on ][ sync now ][ places ]              ▸ account id
```

Each card shows its two or three primary rows; everything else is behind the card's disclosure.

**Pros** smallest change; no routing; immediately less overwhelming. **Cons** still one long page, still no
search, deep links still impossible; the "which pane am I in" problem returns as soon as a card is opened.
**Effort** small.

## Recommendation

**A, with B's search field and C's cards.** Concretely:

- the settings modal becomes a **view** with a URL (`#/settings/<pane>`), a back control, and `Esc`;
- a **sidebar** (desktop) / **drill-in list** (mobile) of seven panes;
- inside a pane, **cards** of 2–6 rows; **one status line** per pane;
- a **search field** at the top of the list (mobile) and of the sidebar (desktop) that filters panes *and* rows,
  and deep-links to the control with a brief highlight;
- **destructive actions** move to a "Danger" card at the bottom of the pane that owns them, with the consequence
  spelled out on the button ("Clear 34 collected addresses" — counts shown);
- **one saving model**: rows apply at once, a small "Saved" tick appears on the row (the app already works this
  way — do not add a global Save).

### The seven panes, and where every current row goes

| pane | rows |
|---|---|
| **Vault** | bookmarks count, version, created, last activity, plan and storage (`5 KB of 160 KB`), account id (copy), invite code (when one is needed) |
| **Appearance** | text size, theme, list/pills view |
| **Backup** | sealed backup, plain JSON, browser bookmarks, import a file, earlier copies (device history), icons: fetch missing / remove (Advanced: nothing else) |
| **Collected links** | collection on/off, status (`34 addresses · 83 visits`), history import, private windows, group by domain, **Recording rules** card (site rules + exclusions, add/remove), **Limits** card (retention, max addresses, daily cap, visit floor), **Danger**: clear collected links |
| **Sync** | sync on/off, sync now, last synced, places (count + manage), plan, **Danger**: end this account's sync |
| **Activity** | the local log with its one-line explanation, and "these lines do not sync" |
| **This device** | remembered on this device, app version, service-worker update, **Danger**: clear this device |

"Advanced" is not a pane: it is a disclosure inside each pane (account id, invite code, raw policy JSON if it is
ever needed).

### Behaviour details worth fixing while the layout is rebuilt

- **A rule change says what it does.** In the rule dialog: "Visits under this site are added into one row. The pages
  are not kept, so moving back later will not bring them back." — the 0.2.10 behaviour, on the screen where it
  happens.
- **Counts on destructive buttons** (`Clear 34 collected addresses`, `Remove 6 icons`).
- **Search indexes synonyms**: "private" → private windows; "storage" → size; "logout" → sync off; "delete" → clear.
- **Keyboard**: `/` search, ↑↓ results, Enter opens, Esc back one level, then closes.
- **A11y**: `<nav aria-label="Settings">`, `aria-current="page"`, focus moves to the pane title on open, focus
  returns to the settings button on close, 44 px rows, 2 px focus rings, works at 200 % zoom and at 360 px.
- **No new dependency**: the layout is CSS grid; icons stay inline SVG; nothing is fetched.

## Migration (each step ships alone)

1. **Route the view.** `#/settings` with a pane segment; back/Esc; the modal disappears. Keep the current body
   rendering inside the pane, so nothing is lost while the shell changes. *(This is also the step that fixes deep
   links for support answers.)*
2. **The frame.** Sidebar/drill-in, pane titles, one status line per pane, search that filters the list.
3. **Move the rows** into the seven panes and the cards; split "Recording rules" and "Limits" out of the pile.
4. **Danger cards and consequence copy**; counts on destructive buttons; the rule-dialog sentence.
5. **Polish**: synonyms, highlight-on-deep-link, keyboard map, 200 %/360 px pass.

Steps 1–2 are structural and reversible; 3–4 are the ones that change what people see.

## Open questions

- Does the app want the settings to be a **route** (shareable `#/settings/sync`) or stay a modal for one more
  release? The recommendation assumes a route.
- Should the **activity log** stay in settings, or move to its own small page reached from the footer, since it is a
  reading surface rather than a setting?
- Is **"invite code"** an end-user setting at all, or should it appear only in the refused state (it does today)?
