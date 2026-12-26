# Contributing to Xenon Sync

Thanks for helping. Xenon Sync is three parts that must agree with each other,
so a little context goes a long way:

| Directory     | What it is                                                        |
|---------------|-------------------------------------------------------------------|
| `server/`     | Rust (axum, SQLx) sync API and WebSocket server, PostgreSQL or SQLite       |
| `web/`        | React + TypeScript dashboard (accounts, devices, settings)        |
| `extension/`  | TypeScript Manifest V3 browser extension (the sync client)        |
| `docs/`       | Architecture, protocol, encryption, security, deployment and release documents |

The documents in `docs/` are normative. Read [`docs/protocol.md`](docs/protocol.md)
and [`docs/encryption.md`](docs/encryption.md) before changing sync behavior,
and open an issue first for anything that changes the wire format or the
encryption model: a change there affects every deployed client.

By contributing you agree that your work is licensed under the project's
[GPL-3.0-only license](LICENSE). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Security problems go through [SECURITY.md](SECURITY.md), never a public issue.

## Development setup

You need a recent stable Rust toolchain (with `rustfmt` and `clippy`),
Node.js and pnpm, and PostgreSQL 16. Docker is optional; it is only needed
to try the images or the Compose stack.

### Server

For a local SQLite installation, follow the [SQLite instructions](docs/deployment.md#sqlite).
Build with `SQLX_OFFLINE=true cargo build --locked`. The [SQLite suite](docs/testing.md#sqlite)
can run independently. The full tests also need PostgreSQL.

1. Start a PostgreSQL 16 you can create databases in. With Docker:

   ```bash
   docker run -d --name xenonsync-pg -p 5432:5432 \
     -e POSTGRES_USER=xenon -e POSTGRES_PASSWORD=xenon -e POSTGRES_DB=xenonsync \
     postgres:16-alpine
   ```

   With a system PostgreSQL, create a superuser (or a role with `CREATEDB`)
   and a database: `createuser -s xenon` and `createdb -O xenon xenonsync`.
   `cargo test` runs every integration test in its own throwaway database, so
   the role must be able to create databases.

2. Configure the server:

   ```bash
   cd server
   if [ ! -e .env ] && [ ! -L .env ]; then
     (umask 077 && cp .env.example .env)
     # Set JWT_SIGNING_KEY in the new file using openssl rand -base64 48.
   fi
   ```

3. Export `DATABASE_URL` with the same value as in `.env`. Start with a fresh
   database. The server embeds the migrations and applies them at startup.
   For a first run without a SQLx CLI, use the committed query cache to
   compile the server before the database has tables:

   ```bash
   SQLX_OFFLINE=true cargo run --locked
   ```

   Alternatively, to prepare the database without running the server, use
   the SQLx CLI from the next section in `server/`:

   ```bash
   sqlx migrate run
   sqlx migrate info
   ```

   Both paths record version 1 and its checksum. Running the SQL directly
   with `psql` is suitable only for a disposable query compilation database
   like CI's. It leaves no SQLx history for startup or backup.

4. Run it:

   ```bash
   cargo run          # listens on 127.0.0.1:8080
   cargo test --locked
   ```

   Tests need `DATABASE_URL` in the environment (or in `server/.env`).

#### The SQLx offline cache

The Docker image compiles with `SQLX_OFFLINE=true`, using the query metadata
committed in `server/.sqlx/` instead of a live database. If you **add or change
a `query!`, `query_as!` or `query_scalar!` macro in `server/src`**, regenerate
the cache or the image build breaks:

```bash
cargo install sqlx-cli --version '^0.9' --no-default-features --features postgres,rustls --locked   # once
cd server
cargo sqlx prepare          # DATABASE_URL set, schema applied; do not pass --tests
git add .sqlx               # includes deletions of entries that no longer apply
SQLX_OFFLINE=true cargo check --locked --lib --bins   # must pass: this is what CI runs
```

Queries in `server/tests/` use the live database and are deliberately not cached.

#### Schema changes

The PostgreSQL baseline is [`0001_init.sql`](server/migrations/0001_init.sql).
It replaces the development schema before the first deployment. Explicitly
create a fresh database for any pre-release fixtures and regenerate them.
Do not edit SQLx history, bypass checksum checks or import old fixtures.

Published migrations are append-only. Add the next numbered file in
`server/migrations/`, keep it additive and backward compatible, then check
the offline cache as above. Review backup compatibility with each schema
change. SQLx checks the recorded migration checksums at startup.

### JavaScript workspace

The extension, dashboard and hosted backend share one pnpm workspace with one
`pnpm-lock.yaml` at the repository root. Node's major version is in
`.node-version`, which version managers such as mise, fnm and nvm read; pnpm's
version is `packageManager` in the root `package.json`, which
`corepack enable pnpm` installs. Install workspace dependencies from the
repository root:

```bash
pnpm install --frozen-lockfile
pnpm lint        # oxlint
pnpm fmt         # oxfmt; pnpm fmt:check only checks
git config core.hooksPath .githooks   # once: the pre-push hook below
```

### Hosted accounts

Run `pnpm --dir hosted run typecheck` and `pnpm --dir hosted test` from the
root. [Hosted tests](docs/testing.md#hosted-accounts-hosted) use synthetic
WebAuthn credentials and an in-memory Convex deployment. No cloud project,
SQL service, email delivery or device is needed.

### Extension

```bash
cd extension
pnpm run typecheck
pnpm test
pnpm run build          # Chrome, output in extension/dist/
pnpm run build:firefox  # Firefox, output in extension/dist-firefox/
```

Shared code lives in `src/`. What differs per browser lives in `chrome/` and
`firefox/` (each has its `manifest.json` and a `platform.ts`); shared code
reaches it only through `import { platform } from "@platform"`, which each
build points at its own folder. Keep browser-specific code there, not behind
runtime checks in `src/`: then a change for one browser leaves the other's
package byte-identical.

To try it, open `chrome://extensions`, enable Developer mode and load
`extension/dist/` as an unpacked extension. The popup is the whole UI; set its
Server URL to your dashboard's origin (HTTPS, except `localhost`).

A package offers Xenon Accounts only if both `VITE_XENON_ACCOUNTS_URL` (the
service's HTTP actions origin, as for the account portal) and
`VITE_XENON_DEPLOYMENT_URL` (its deployment origin) are set when it is built.
Without them, as in the builds above, the popup asks for a server directly. The
release workflow sets the managed service's. See
[Xenon Accounts in the extension](docs/deployment.md#xenon-accounts-in-the-extension).

**Targets and packages.** [`targets.ts`](extension/targets.ts) is the one table
of what the extension is built for: the two packages, their stores and extension
IDs, the site that may talk to them, what each can do and the browsers they were
run in. [`store/listing.json`](extension/store/listing.json) holds the text and
the reason for every permission that the stores ask for. `scripts/check-packages.mjs`
compares both built packages with them, and refuses an unexpected file, address
or permission; the design check and the release run it. Add a permission or an
address in its list in the same change as the code that needs it.

`pnpm run package` builds, checks and packs the last commit as a release does
([what it writes](docs/releasing.md#the-extension-packages)). It needs a clean
working tree and both origins.

**Design check.** `pnpm run design:check` builds both packages and checks them
offline: the files each contains, its design pin, and every popup and approval
page in light, dark, Arabic, German and 200% text, `dist/` in Chromium and
`dist-firefox/` in Firefox. It uses synthetic data and needs no server.
Screenshots go to `extension/dist-design-check/screenshots`, and those of the
store listing, in each store's size, to `extension/dist-design-check/store`. CI
keeps the latter as the `store-screenshots` artifact. Install its
browsers once with `pnpm --dir ../web exec playwright-core install --with-deps chromium firefox`.

**End-to-end test.** `pnpm run test:e2e` drives the built extension in two
throwaway browser profiles against a local stack and checks every feature
from a user's side: connecting (password, and approval from the other
browser), bookmark create, rename, move and delete, live updates, history,
tabs under "ask" (including Restore all) and "automatic", tab groups, new
windows, restore points (merge, exact one-folder, pinning, the automatic point
before a large deletion), history retention and "Sync older history",
languages (Arabic right to left), updating the extension, no access to private
windows, a stopped service worker, Disconnect, and on the dashboard: passkey, password reset with two
browsers and with the recovery code, password change, devices, sync settings,
restore points, web sessions and account deletion. It fails if the
extension logs any error or warning during the run. It needs a Chromium-based
browser. It creates accounts, so it only accepts a local server; give it a stack
of its own. An `https://localhost` address may have a certificate nobody trusts.
CI runs it for the [handoff report](docs/handoff.md) only.

```bash
# from the repository root, with .env set up as in the README
WEB_PORT=127.0.0.1:5174 docker compose -p xenonsync-e2e up -d --build
cd extension && pnpm run build
XENON_SYNC_E2E_URL=http://localhost:5174 XENON_SYNC_E2E_BROWSER=/usr/bin/chromium pnpm run test:e2e
cd .. && docker compose -p xenonsync-e2e down -v
```

`XENON_SYNC_E2E_BROWSER_B` runs the second device in a different browser.
Set it to Firefox (`/usr/bin/firefox`, after `pnpm run build:firefox`) to test
Chromium and Firefox syncing with each other: the test drives Firefox over its
built-in WebDriver BiDi, so no geckodriver is needed, and adds Firefox-only
checks (separators and the Bookmarks Menu in both directions). The first
device must be Chromium-based.

**Hosted end-to-end tests.** `pnpm run test:e2e:hosted` builds the extension and
the account portal for two synthetic origins and drives them in throwaway
profiles against a local Convex backend. `hosted.e2e.mjs` covers, in Chromium: opting in, a passkey-only
sign-up, setup and the kit check, a second browser that is denied, cancelled
and approved, merging bookmarks both browsers had, sharing and sending tabs, a
restore point made in one browser and restored in the other, an update that keeps
the device and its keys, a private window it must not see, the portal's Vault
with a new bookmark, several moved and deleted together, one folder restored
from the timeline and a rename, export, removal with a key change,
disconnecting, and recovery with the kit. It checks that the extension sends
nothing before opting in or after disconnecting, and that no request holds a
kit, a device name, a bookmark or a tab. It resolves every other host to
nothing.

`accounts.e2e.mjs` covers signing up with Apple, Google, GitHub and a passkey,
email codes, a provider that is cancelled or down, edits made offline in both
browsers, removed devices, deleting the account, and the portal's Vault: the
approval, a declined one, edits, the addresses it refuses, that no key is in the
page, and what locks it. The providers are local stand-ins
(`extension/e2e/providers.mjs`) with a certificate made for the run. The backend
accepts it on Linux only, so this test runs on Linux only.

```bash
# from extension/
XENON_SYNC_E2E_BROWSER=/usr/bin/chromium pnpm run test:e2e:hosted

# only one of them, once everything is built, and with Firefox as the second browser
XENON_SYNC_E2E_BROWSER=/usr/bin/chromium XENON_SYNC_E2E_BROWSER_B=/usr/bin/firefox \
  node e2e/hosted-backend.mjs accounts.e2e.mjs
```

On another system, run them in the `mcr.microsoft.com/playwright` container of
the version `web/package.json` pins, on a copy of the checkout.

`XENON_SYNC_E2E_REPORTS` names a directory where every end-to-end test writes its
checks as JSON, for the [handoff report](docs/handoff.md).

It starts the backend in `hosted/` and removes it at the end, downloading the
version pinned in `extension/e2e/hosted-backend.mjs` the first time. It stops
if `hosted/` already has a deployment configured. CI runs it whenever the
extension, the web code or the account service changes. Run it with nothing
else busy: on an overloaded computer its waits can time out.

**Other browsers.** The end-to-end tests also run in Chrome, Brave, Helium,
Opera and Vivaldi, except the hosted one in Vivaldi. `XENON_SYNC_E2E_HEADED=1` opens windows, which Opera and
Vivaldi need; on Linux that takes a display, such as Xvfb.
`XENON_SYNC_E2E_BROWSER_ARGS` adds switches: `--disable-vivaldi` for Vivaldi,
since an automated run can't use its own interface, and `--no-sandbox` in a
container. After a run in a new browser or version, update `BROWSERS` in
`extension/targets.ts` and [`docs/browsers.md`](docs/browsers.md).

### Web dashboard

```bash
cd web
pnpm run typecheck
pnpm test
pnpm run build
# the Xenon Account portal
VITE_XENON_ACCOUNTS_URL=https://accounts.example.test VITE_XENON_DEPLOYMENT_URL=https://deployment.example.test pnpm run build:hosted
pnpm run design:static  # export pinned @xenonbrowser/design static assets
pnpm exec playwright-core install --with-deps chromium  # one-time browser install before offline audit
pnpm run design:check   # offline browser audit (CSP, light/dark, RTL, 200% text, subpath, phone/Duo viewports)
pnpm run dev            # Vite dev server on :5173; needs the server on :8080
```

The dev server does not proxy `/api` for you: either serve the dashboard from
the Compose stack (`docker compose up --build`) or set `VITE_API_BASE_URL` to
the server's address and add that origin to the server's `CORS_ALLOWED_ORIGINS`.

### Design updates

The dashboard, the Xenon Account portal, both extension
packages and the code email's color test (`hosted/`) share one `@xenonbrowser/design` pin: the `catalog:` entry in
[`pnpm-workspace.yaml`](pnpm-workspace.yaml), set to the full source commit of a
published design release. A later workspace package joins it by naming
`"@xenonbrowser/design": "catalog:"`. Dependabot skips this package; one command
proposes its updates:

```bash
pnpm --dir web run design:update          # report the newest stable release (exit 1 when newer)
pnpm --dir web run design:update --write  # pin it, regenerate pnpm-lock.yaml, print the PR body
```

`--write` selects the newest stable release with the design package's shared
update-proposal check, never a draft or prerelease, and stops on duplicate,
conflicting or moved release mappings or a release manifest that names another
commit. It pins the release's commit, runs `pnpm install` and checks the pin,
the lockfile and each consumer's installed files against the release with the
same check, putting both files back if any of them disagree. `--releases <file>`
reads a reviewed release list instead of GitHub.

Open the result as a pull request under your own account with the printed
body. It changes only `pnpm-workspace.yaml` and `pnpm-lock.yaml`, so CI runs the
web, hosted, extension and js suites and not the server. Before merging, attach
the screenshots of both `design:check` runs (`web/` and `extension/`) and run the single-container image check
(`docker buildx bake`, then `standalone/check.sh`). Never merge a visual change
without that review. To hold an update, close its pull request; to roll one
back, revert its merge commit. Other design consumers update and roll back on
their own.

## Checks CI runs

Every pull request, every push to `main` and every manual run runs
[`ci.yml`](.github/workflows/ci.yml), following
[CI.md](https://github.com/MaudeCode/.github/blob/main/CI.md) in MaudeCode/.github.
[`.github/ci-suites.json`](.github/ci-suites.json) routes changed paths to seven
suites. The Rust `server` and Convex `hosted` jobs are independent. Changes
to `hosted/`, `extension/` or `web/` select their own suite, `js` for
lint and formatting, and `e2e`, which runs the three together in Chromium. The `cargo audit` and `pnpm audit` jobs belong to no
suite: every run runs both, whatever changed. The shared protocol fixture also
selects `hosted` and `server`. The `conformance` suite compares the outcomes
both of those jobs publish across all
[seven configurations](docs/testing.md#conformance-across-configurations).
The shared fixtures, `conformance/` and the test harnesses in `server/tests/`
and `hosted/tests/` select it together with `server` and `hosted`; a release
that reruns it reruns both. So do the hosted deployment workflows, their
scripts and the portal's Vercel build, whose [contract tests](docs/testing.md#deployment-workflows) it runs. Only the suites a change reaches run; a path no rule names,
and a manual run, run them all. Each pull request uses its full diff from
the merge base. A documentation-only push to a PR that already changes
`server/Cargo.toml` still selects the server suite. Dependabot follows the
same rules. The root package manifest and Node version select all seven suites
because the server test rules also use the pinned Node toolchain. The pnpm
lockfile and workspace configuration select `extension`, `web`, `hosted`, `e2e`
and `js` but not `server` or `conformance`, so a design update does not run the
Rust tests. `third-party-licenses.ts` selects the two clients and `js`.
`server/Cargo.lock` selects only `server`.

Merging to `main` requires signed commits, resolved conversations and green
`CI Gate` and `release-freeze` checks. CI Gate checks every
selected job. Run `pnpm exec maudecode-ci suites --base origin/main --merge-base --explain`
to see why a path selects a suite.

The pre-push hook (`git config core.hooksPath .githooks` after
`pnpm install --frozen-lockfile`) runs the selected suites' fast checks,
including the [test rules](docs/testing.md#test-checks), from the
`prePush` entries in the suites file. Never push with
`--no-verify`; fix the failure and push again. Run the full checks locally
before you push:

```bash
# server/
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked  # CI splits this into nextest and doctests (docs/testing.md)
SQLX_OFFLINE=true cargo check --locked --lib --bins
cargo audit                                  # cargo install cargo-audit --locked

# hosted/
pnpm run typecheck && pnpm test

# extension/ and web/, each
pnpm run typecheck && pnpm test && pnpm run build

# repository root
pnpm lint && pnpm fmt:check
pnpm audit --audit-level moderate
node --test "conformance/*.test.mjs"   # the gate's own tests; the full comparison is in docs/testing.md
```

A release reuses each suite that a push or manual run of `ci.yml` already
passed on the release commit, runs the others on that commit, and tags,
pushes or publishes nothing until every suite has passed there.

## Making a change

- **Keep pull requests focused.** One logical change each; unrelated cleanups
  go in their own PR.
- **Write the test first when you can**, and include one with every behavior
  change or bug fix. Don't skip or disable a failing test to get green.
- **Match the surrounding code**: naming, comment density, error handling.
  Comments explain *why*, not what.
- **Update the docs** that describe what you changed (`docs/protocol.md` for
  the API and wire format, `docs/security.md` for security behavior,
  `docs/deployment.md` and `.env.example` for configuration).
- **Add a line under "Unreleased" in [`CHANGELOG.md`](CHANGELOG.md)** for
  anything a user or operator will notice.
- **Commit messages**: a short imperative summary with an optional type prefix
  (`fix:`, `feat:`, `chore:`, `docs:`, `ci:`), then a body that says why.
- Never commit secrets, real browsing data, or personal information, and
  don't paste them into issues or screenshots.
- **New dependencies** must be under a permissive license that is compatible
  with GPL-3.0-only. For the server, the allowed licenses are listed in
  `server/about.toml`, and the server image build (which also runs on pull
  requests) fails on anything else. To check locally:
  `cargo install cargo-about --locked --version 0.9.3 --features cli`, then
  `cargo about generate --locked about.hbs` in `server/`. The web and extension
  builds list the licenses of everything they bundle in
  `dist/THIRD_PARTY_LICENSES.txt`.

### Versions and releases

A maintainer dispatches the release workflow for a specific version and commit. Keep ordinary pull requests independent of release versioning. See [the release guide](docs/releasing.md).

## Translations

The extension popup and the web dashboard are available in English (`en`, the
default and the fallback for any missing text), Hungarian (`hu`), German
(`de`), Spanish (`es`), French (`fr`), Simplified Chinese (`zh-CN`) and Arabic (`ar`, shown
right to left). The language follows the browser, and can be changed in the
dashboard's sidebar and the popup's settings. Each of the two remembers its own
choice. The server is not translated: it sends an error `code`, which the
clients word themselves, with the server's English `message` as the fallback.

- **Web:** `web/src/i18n/locales/<lang>.json`, nested keys, `{{name}}` for
  values, `<strong>`/`<code>`/`<anchor>` tags where the text holds markup.
  Use `t("section.key")` (from `useTranslation()`). Errors shown to people are
  thrown as `LocalizedError` (`web/src/i18n/errors.ts`), not as English text.
- **Extension:** `extension/_locales/<lang>/messages.json` (`zh_CN` for
  `zh-CN`), Chrome's format, flat keys, `{name}` for values. Use `t("key")` or
  `tp("key", count)` from `extension/src/i18n.ts`. Plural messages have one key
  per form (`key_one`, `key_other`, and for Arabic also `_zero`, `_two`,
  `_few`, `_many`). Don't write a literal `$`. The service worker sends
  codes, never English sentences, for anything the popup shows.

To add a language, add it to the `LANGUAGES` list in
`web/src/i18n/languages.ts` and `extension/src/i18n.ts`, import its catalog in
`web/src/i18n/index.ts`, and add the catalog files. To change a text, change
it in `en` first, then in every other language. The tests (`pnpm test` in
`web/` and `extension/`) fail when a language has different keys or
placeholders than English, or lacks a plural form its language uses. The
extension's end-to-end test pins the browser to `--lang=en-US`, because it
selects elements by their English text.

## Reporting bugs and proposing features

Use the issue templates. For anything security-related, follow
[SECURITY.md](SECURITY.md) instead.
