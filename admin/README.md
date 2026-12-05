# bookmarks-admin

The operator view of the Bookmarks account objects: how many accounts exist against the cap,
how much space each holds, how it was admitted, first setup, last sign-in, the
number of live places, and whether the account is disabled. It lives in `admin/` of this repository and
deploys as its own Worker, separate from the public app.

`admin/` here is the source of the operator Worker. The separate
`Aravinth-Earth/bookmarks-admin` repository is archived; Workers Builds builds this folder (root
`admin`) from the same repository as the public app.

The Worker must never expose vault content. A row is identified by the first six hex characters
of the SHA-256 of the account id; no bookmark, name, URL, icon, key, auth secret, session token
or sealed blob is read out, held, logged or rendered. The JSON summary never carries a full
account id; the authenticated page carries it only in a hidden field for the action forms.

The runbook — secrets, the cap, codes, disable vs end, and what the page can and cannot see —
is [docs/operator.md](docs/operator.md).

## How it is wired

It reads the public Worker's data through cross-script Durable Object bindings in
`wrangler.toml`:

| Binding    | Class      | `script_name` | What it is                          |
| ---------- | ---------- | ------------- | ----------------------------------- |
| `VAULTS`   | `Vault`    | `bookmarks`   | one object per account              |
| `REGISTRY` | `Registry` | `bookmarks`   | the account id list and the cap     |

The classes, their storage and their migrations stay in the `bookmarks` Worker. This Worker
only calls their operator routes:

- `GET /admin-list` on the Registry → `{ ids, count, max }`
- `GET /admin-stats` on each Vault → `{ plan, via, units, createdAt, lastSeenAt, paidUntil,
  vaultVersion, ctChars, storedChars, historyChars, updatedAt, capChars, sessions, places, rows,
  traffic, protocol, blob, blobRetiredAt, disabled, pausedAt }`
- `POST /admin-disable` / `POST /admin-enable` / `POST /admin-delete` / `POST /admin-cap` on a Vault, with the
  `x-admin-secret` header; the first writes a reversible switch, the last removes the account
  keys and releases the Registry slot

Those routes are reachable only through a binding: the public app's API answers 404 for any
`/a/<id>/admin-…` path before dispatch, so a browser cannot reach them.

`GET /api/summary` asks both and answers the aggregation. `GET /` renders the same numbers as a
server-rendered table. Neither response is cached, both carry `x-robots-tag: noindex`, the page
carries a `default-src 'none'` policy with no script at all, and nothing is stored on the
client.

## Access

No data route is public. Three secrets must exist on the deployed Worker —
`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_SECRET` — and until all three are
present and non-empty **every path answers `503` with one plain sentence**, without rendering
the table and without reading a Durable Object. That is the state a fresh deploy starts in, so
a merge that lands before the secrets are set exposes nothing.

Sign-in is a GitHub OAuth app whose callback is `https://admin.332321.xyz/auth/callback`:

- `GET /auth` puts a random `state` in a ten-minute `__Host-admin-state` cookie and redirects to
  `https://github.com/login/oauth/authorize` with `client_id`, `redirect_uri`, an empty `scope`
  and that `state`.
- `GET /auth/callback` compares the returned `state` with the cookie (the cookie is cleared
  either way), exchanges the code at `https://github.com/login/oauth/access_token`, reads
  `login` from `https://api.github.com/user`, and accepts only `ALLOWED_LOGIN`, matched
  case-insensitively. The code and the access token are never logged, stored in a cookie or
  returned in a response. Any other outcome is `403` with one sentence.
- On success the session cookie is `__Host-admin`, whose value is `<issuedAt>.<hmac>`: an
  HMAC-SHA256 of the timestamp under `SESSION_SECRET`, compared in constant time. It is set
  `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`. A malformed, tampered or older
  than seven days value is not a session.
- `GET /auth/logout` clears the cookie and redirects to `/`.

Without a valid session `/` redirects to `/auth` and `/api/summary` answers `401` JSON.
`ALLOWED_LOGIN` is the only value in `[vars]` in `wrangler.toml`. The page keeps `no-store`,
`x-robots-tag: noindex` and its `default-src 'none'` policy.

Set the three sign-in secrets out of band, once per Worker; they are never in this repository:

```sh
cf workers secrets update GITHUB_CLIENT_ID --worker bookmarks-admin --text '<github client id>'
cf workers secrets update GITHUB_CLIENT_SECRET --worker bookmarks-admin --text '<github client secret>'
cf workers secrets update SESSION_SECRET --worker bookmarks-admin --text "$(openssl rand -hex 32)"
```

The Worker keeps answering `503` on every route until all three exist.

The account actions need one more secret on **both** Workers, with the same value:

```sh
cf workers secrets update VAULT_ADMIN_SECRET --worker bookmarks-admin --text "$(openssl rand -hex 32)"
cf workers secrets update ADMIN_SECRET --worker bookmarks --text '<the same value>'
```

Without it the page still reads and shows a banner; the action forms are not drawn. The shared
secret is in addition to the GitHub session: the Vault object refuses a write without it.

Every form carries a per-session CSRF token derived from the signed session and
`SESSION_SECRET`; a cross-origin form post has neither the cookie nor the token and is refused
before the body reaches the Registry or a Vault.

## Deploy

The repository is connected to Workers Builds; a merge to `main` builds and deploys the Worker
to `admin.332321.xyz`. A manual `wrangler deploy` is not part of the workflow, and the bindings
above only resolve while the `bookmarks` Worker is deployed on the same account.

## Tests

```
npm test
```

`tests/summary.test.mjs` exercises the aggregation and the actions with fake Durable Object
stubs, `tests/auth.test.mjs` exercises the gate with a stubbed GitHub, and
`tests/format.test.mjs` asserts the rendered page — captions, column scopes, a label on every
control, both empty states, the notice, and that no wide element escapes its scroll region. No
network, no credentials, synthetic ids only. Every request in the aggregation tests carries a
signed session cookie, because no route answers without one.

## Which account may sign in

`ADMIN_USER_ID` is the numeric GitHub id of the one account allowed through the gate, set as a secret
(`wrangler secret put ADMIN_USER_ID`). It wins over `ADMIN_LOGIN`, because a login can be renamed and the name
then belongs to whoever takes it. `ADMIN_LOGIN` stays readable as the fallback for a deployment that has not been
migrated. The operator secret shared with the public Worker (`VAULT_ADMIN_SECRET` / `ADMIN_SECRET`) must be at
least 32 bytes; the object refuses anything shorter.
