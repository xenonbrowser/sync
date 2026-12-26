# Handoff to the native app

One report says whether a revision's desktop extensions, account portal,
self-hosted server and website work together, so that native app work
(XEN-2) can build on it. It fails on a result that is missing, failed or from
another revision.

Passing opens nothing. Sign-up stays closed, the website shows no Sync page
and no download, and no app is claimed to exist. What still needs its own approval is listed
in the report as `liveGates` and [below](#what-it-does-not-prove).

## Run it

Start the [Readiness workflow](../.github/workflows/readiness.yml) on a branch,
with an optional `sha`. It also runs on a pull request that changes one of its
scripts. Every job checks out the same commit. The report is the
`xenon-handoff-report` artifact.

| Job | What it adds |
|-----|--------------|
| `ci`, `readiness / …` | The [readiness report](readiness.md): the seven configurations, both operator guides and every CI suite. Its `extension` suite builds the packages and its `e2e` suite runs them with a local copy of the managed service |
| `handoff / own server` | [`installed.sh`](../conformance/installed.sh): the installed extension with the SQLite image and with PostgreSQL, in Chromium pairs and in Chromium with Firefox |
| `handoff / website` | [`website.mjs`](../conformance/website.mjs): the website at the commit [`handoff.json`](../conformance/handoff.json) records, against this revision |
| `handoff / report` | [`handoff.mjs`](../conformance/handoff.mjs): the report |

To reproduce it locally from a clean checkout of the commit:

1. Write the runs into one directory: `export XENON_SYNC_E2E_REPORTS="$(mktemp -d)"`.
2. Run the two [hosted end-to-end tests](../CONTRIBUTING.md#extension) in
   Chromium, then `accounts.e2e.mjs` with Firefox. They need Linux.
3. Build both packages (`pnpm --dir extension run build`, then `build:firefox`)
   and the image (`docker buildx bake`). Set `XENON_SYNC_E2E_BROWSER` to a
   Chromium and `XENON_SYNC_E2E_FIREFOX` to a Firefox, then run
   `conformance/installed.sh sqlite "$XENON_SYNC_E2E_REPORTS"`, and again with
   `postgresql`.
4. Check out the website's recorded commit, run
   `pnpm install --frozen-lockfile --ignore-scripts` in it, and pass it to
   `node conformance/website.mjs`.
5. Set `VITE_XENON_ACCOUNTS_URL=https://accounts.example.test` and
   `VITE_XENON_DEPLOYMENT_URL=https://deployment.example.test`, build the
   packages with `pnpm --dir extension run package`, and make the
   [readiness report](readiness.md#run-it).
6. Pass all of it to `node conformance/handoff.mjs`. It prints its arguments.

## What it checks

[`handoff.json`](../conformance/handoff.json) names every required run and,
for each area, the checks it must hold. Renaming a check there or in a test
without the other fails `conformance/handoff.test.mjs`.

| Area | Where |
|------|-------|
| Sign-up with a passkey, Apple, Google and GitHub, with and without an email address; a code that signs in; a provider that is cancelled or down | [`accounts.e2e.mjs`](../extension/e2e/accounts.e2e.mjs) |
| Pairing approved, denied and cancelled; removed devices; export; recovery with the kit | [`hosted.e2e.mjs`](../extension/e2e/hosted.e2e.mjs) |
| Bookmarks both ways, edits made offline in both browsers, tabs, deletion of the account | `accounts.e2e.mjs` |
| The portal's Vault: approval in the extension's own window, nothing shown when declined, edits, an address refused that is no web page, no key in the page, and the lock on leaving or signing out. When the tab closes, the run sees the extension close the window it opened for that tab. [`bridge.test.ts`](../extension/src/portal/bridge.test.ts) checks that the same call ends the session | `accounts.e2e.mjs`, in Chromium and in Firefox |
| Nothing sent before opting in or after disconnecting, and no private window | Both |
| Analytics hold daily totals only, and the service contacts its providers only | [`hosted-backend.mjs`](../extension/e2e/hosted-backend.mjs) |
| What the public status page reads of the service | `hosted/tests/health.test.ts`, in the `hosted` suite |
| Reconnecting, updating and restoring with SQLite and PostgreSQL | [`sync.e2e.mjs`](../extension/e2e/sync.e2e.mjs) |
| The website's downloads, table of what syncs, companies, guide links, offline assets and pages before launch | `website.mjs` |
| One design update and its rollback, in the dashboard and the extension | [`design-update.test.ts`](../web/src/design-update.test.ts), in the `web` suite. The website has its own, which `website.mjs` runs |
| Opera | [Tested by hand](browsers.md#opera). The report fails when [`targets.ts`](../extension/targets.ts) has no version of Opera, Chromium or Firefox that passed with both services |

## For the Swift client

The report lists each fixture with its schema and SHA-256. Everything in them is
synthetic.

| Fixture | Use |
|---------|-----|
| [`protocol-v1.json`](../web/src/vault/fixtures/protocol-v1.json) | `endpoints`: which address of a server of your own to accept, and what to connect to. `negotiation`: which service to accept. `records` and `traces`: what to do with its data ([how to read it](testing.md#portable-sync-vectors)) |
| [`extension-vectors.json`](../web/src/vault/fixtures/extension-vectors.json), [`approval-vector.json`](../web/src/crypto/fixtures/approval-vector.json) | Encryption and approval of a device |
| [`native-sign-in-v1.json`](../web/src/vault/fixtures/native-sign-in-v1.json) | [Signing in from the app](testing.md#native-sign-in-examples) |
| [`ruleset-vector.json`](../web/src/rulesets/fixtures/ruleset-vector.json), [`matcher-vectors.json`](../web/src/rulesets/fixtures/matcher-vectors.json) | Rulesets of a server of your own |

A client works with a revision when it passes the fixtures with the digests of
that revision's report.

## The report

- `areas`: each area above, `passed` or `failed`. `runs`: each run with its
  browsers' versions and how many checks passed.
- `versions`: migrations, protocol and design pin. `configurations` and
  `operatorGuides`: from the readiness report.
- `packages`: both packages' files, versions and SHA-256, with the state of
  each store. They are built for synthetic origins, so a release's differ. The
  runs load builds of the same commit made for the test, not these files.
- `browsers`: what [`targets.ts`](../extension/targets.ts) records: each tested
  browser and version with what the extension can do in it. The versions of this
  report's own runs are in `runs`.
- `fixtures`, `website`, `limits`, `liveGates` and `errors`.

## What it does not prove

- Apple, Google, GitHub, Resend, PostHog, Convex and Vercel on real accounts
  and domains. The tests use [stand-ins](../extension/e2e/providers.mjs), and
  the service at synthetic origins.
- That someone outside the project has reviewed the encryption.
- A store's review, listing, signature or update of the extension.
- The browsers' own permission questions, which the tests grant in advance.
- Anything in the native app.

## Before an approved listing goes live

The website's `site/src/sync-clients.json` lists each store as `pending`, with no
address. When a store approves the extension, in this order:

1. Read the listing back into the release's JSON file
   ([releasing.md](releasing.md#read-the-stores-back)).
2. In the website, set that client to `verified` with the listing's address and
   what the extension syncs there. Leave out what [browsers.md](browsers.md)
   says the browser cannot do.
3. Record the website's new commit in `handoff.json`, change the check that
   expects every client to be pending, and run the workflow again.
4. Switch desktop downloads on for the website's build.
