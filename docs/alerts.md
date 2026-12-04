# Sign-in failure alerts

One notification rule turns a sustained set of wrong proofs into an **operator signal**. It is
`alerts/signin-failures.json`, beside `wrangler.toml`; this page says what it counts, what it
cannot tell you, where it is created, and what to do when it fires.

It is not a lock, a ban, or a message to the person whose vault it is. The account is end-to-end
encrypted and this deployment holds no address for anyone, so the only recipient is the operator.
What the rule adds is knowing that something is happening; it does not change what the service
does.

## What it counts

Two kinds of line, both written by the account object (`src/events.js`, README "Events"):

| Line | Filter | Why |
|---|---|---|
| `signin_failed` | `reason = bad_proof` | The only refusal recorded against a source, and the only one that means a proof was presented and was wrong |
| `signin_locked` | none | Written on every refused attempt while a source is locked (`reason: locked`) or the account is throttled (`reason: throttled`) |

The other `signin_failed` reasons are deliberately **not** counted, because they are not guessing:

- `challenge_expired` — the nonce expired before the sign-in was posted; a slow client or a network
  round trip.
- `too_large` — the request body exceeded the small-body limit; a malformed or buggy client.
- `no_account` — nothing answers under that name. A wrong phrase on restore derives a different
  account id, so it usually lands here rather than on `bad_proof`, and the line carries no
  `account` field to group on.

Counting those would make a flaky phone or a probing scan look like an attack on a vault.

## The numbers

Each line names the account as the **first 12 hex characters of SHA-256(account id)**; a line
about a source carries another 12-hex digest, never an address. The rule groups by `account`, so
one vault is one series.

For one account, the rule counts the lines above inside a trailing **fifteen-minute** window and
notifies on the first evaluation that reaches **five**.

Five and fifteen minutes are not chosen here: five wrong proofs from one source is the lock the
account object enforces (`MAX_FAILURES` and `LOCKOUT_MS` in `src/vault.js`), and a source's
failures are forgotten after that same quarter of an hour (`FAILURE_WINDOW_MS`). The threshold is
therefore the smallest sustained set that also locks a source.

A **distributed** attempt looks different: no single source reaches five, so the lines that appear
are `signin_locked` with `reason: throttled`, written when more than twenty failures arrive across
sources inside a minute. The account then waits, doubling from one second and stopping at thirty;
it is never locked, and a correct proof clears the count.

`every_seconds` is the monitor's execution interval and `repeat_seconds` the shortest gap between
repeats while the set stays above the threshold. The interval is no longer than the window, and the
repeat is no shorter than the window, which is what makes "one set, one notification" true rather
than a guess.

## What it cannot tell you

- **Who the person is.** The line carries a digest prefix. Matching it to a row in the operator
  view means hashing that account's id yourself; the page does not do it.
- **Where the traffic came from.** The source is a 12-hex digest of an account-keyed address
  digest. The address is never written and cannot be recovered from the line.
- **Whether anyone was harmed.** The phrase never reaches the server, and guessing a thirteen-word
  phrase is not a realistic path. The lock and the throttle exist to bound resource use, not
  because an attempt could succeed.
- **How to reach the person.** There is no address on file by design. If a real person is stuck,
  they see `retryAfter` in the app and can wait or switch network; they reach support themselves.

## Where it is created

The lines come from Workers Logs: `[observability] enabled = true` in `wrangler.toml` records each
refusal, and the monitor reads the `logs.workersLogs` dataset for the `bookmarks` Worker. The rule
itself is created in the dashboard, because nothing in this repository is a credential and a
deploy cannot carry a destination:

Observability → Alerts → Add, dataset scope this account, dataset Workers Logs, filter
`event = signin_failed AND reason = bad_proof`, plus `event = signin_locked`, metric `COUNT`,
evaluation window 15 minutes, comparison greater than or equal to 5, execution interval 1 minute,
repeat interval 1 hour, destination the operator's email or a webhook. Preview the query against
retained logs before saving: the preview shows the field names this account's dataset uses, and
they are the ones to enter.

`npm run check` refuses a deploy where this rule and the code disagree: an event the rule counts
that `src/` no longer writes, a `signin_failed` filter that is not exactly `bad_proof`, a reason
`src/` never writes, a threshold that is not the lock count, a window that is not the lockout's, an
execution interval longer than the window, or a rule that stopped grouping by the account digest.
The written rule cannot quietly become the wrong rule.

## When it fires

Read that account's lines for the moment:

- `signin_locked` with `reason: "locked"` and a `source` means one source spent five proofs and is
  out for fifteen minutes. Nothing was changed, and every other source can still sign in.
- `signin_locked` with `reason: "throttled"` means more than twenty failures arrived across sources
  inside a minute and the account is answering with a wait of at most thirty seconds.

Neither is a reason to end the account or ask for a new phrase. A correct proof before the fifth
failure clears the count at once, and the account object is untouched.

Sustained notifications for one account digest mean an attempt is in progress and the throttle is
doing its job. There is no user to notify and no phrase to rotate. What an operator can usefully do
is bounded: rate-limit or block at the edge (the logs deliberately do not name the address, so use
the edge analytics for that), or investigate a client bug if `challenge_expired` and `too_large`
spike instead — those are not counted here and are worth their own query.
