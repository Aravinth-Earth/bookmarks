# Security policy

## Reporting a vulnerability

Report privately through GitHub, never in a public issue:

<https://github.com/Aravinth-Earth/bookmarks/security/advisories/new>

If that is unavailable, write to <mailto:aravinth@332321.xyz>.

Include what you can: the address or file involved, the steps that reproduce it, what you expected,
what happened, and the browser or client you used. A screenshot or a request dump helps. Do not
include a vault phrase, a session token or anyone's bookmark data.

## What is in scope

- The Worker and its API (`src/`): account creation and sign-in, sessions, rate limits, the icon
  and title proxy, and the operator routes.
- The browser cryptography and vault (`public/crypto.js`, `public/vault.js`): phrase derivation,
  sealing, unlocking, import and export.
- The companion extension (`extension/`): what it collects, what it stores, and what it can reach.
- The operator view (`admin/`): its sign-in gate and the account actions it exposes.

## What is not

- Anything that needs the phrase, the vault key or an unlocked browser to be the "attacker".
- Volume-based denial of service, scanner output without a reproduction, and reports about headers
  that are already set.
- Testing against a vault you do not own, or against the hosted service in a way that changes data.
- Social engineering.

## Supported

The `main` branch is the supported version, together with the latest extension release. Older
extension builds are not updated.

There is no bug bounty. A confirmed report is acknowledged and credited if you want to be named.
There is no account recovery by design: a lost phrase cannot be restored, and that is not a
vulnerability.
