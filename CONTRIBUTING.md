# Contributing

## Before you start

- Node: the version in `.nvmrc`. `npm ci` installs what the lockfile pins.
- There is no build step for the page. `public/` is served as it is.

```sh
npm ci
npm test          # node --test tests/*.test.mjs
npm run check     # guards over public/, docs and the deploy config
npm run dev       # wrangler dev
npm run test:e2e  # Playwright; install Chromium once with npm run test:e2e:install
```

The extension has its own commands: `npm run extension:dev` writes a loopback copy to
`dist/extension-dev`, and `npm run package:extension` writes the release zip.

## Rules the tests and the guard enforce

- **No third-party code.** No CDN, no web font, no analytics, no vendor script. `npm run check`
  fails when the page loads anything it does not serve itself.
- **The vault stays sealed.** The phrase and the key never leave the browser. The Worker stores
  bytes it cannot read.
- **The extension makes no network request.** `npm run check` fails if it starts to.
- **A merge is a deploy.** `wrangler.toml` runs `npm run check && npm test` on the deploy path, so
  a change that fails either one does not reach the host.

## Pull requests

- One concern per pull request, with the reason in the description.
- Say how you verified it: the commands you ran and what they printed.
- Keep the title in the imperative ("Add…", "Fix…", "Remove…").
- Both CI jobs must pass: `verify` (tests and the guard) and `analyze` (CodeQL).
- New tests are expected for a bug fix and for a behaviour change.

## Security

Do not report a vulnerability in an issue or a pull request. See [SECURITY.md](SECURITY.md).

## Licence

Contributions are accepted under [AGPL-3.0-or-later](LICENSE).
