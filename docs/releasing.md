# Releasing Xenon Sync

This guide is for maintainers. It describes how a release is built and
published, and the one-time repository setup the pipeline depends on. If you
are deploying a server, see [`deployment.md`](deployment.md) instead; for why
the pipeline is shaped this way, see
[`security.md`](security.md#8-release-pipeline).

## Publish a version

Dispatch the Release workflow on main with the version tag and optional commit SHA. Preflight pins that commit and looks up each CI suite (`server`, `extension`, `web`, `js`) that a push or manual run of `ci.yml` already passed on it. The workflow runs every other suite on that commit, and any failure stops the release before anything publishes or is tagged. It then publishes the multi-architecture server and web images, and builds [the extension packages](#the-extension-packages). Stable releases submit to the [extension stores](#extension-stores) that are switched on. The final release job creates the tag and attaches the packages. Prerelease images use versioned tags only.

## The extension packages

`pnpm --dir extension run package <version>` writes everything a release or a
store needs to `extension/dist-packages/`. The release workflow runs it with the
managed service's two origins, and CI runs it for every extension change with
made-up ones.

| File | For |
|------|-----|
| `xenon-sync-extension-chromium-<version>.zip` | Chrome Web Store and Opera Add-ons, and a manual install in a Chromium browser |
| `xenon-sync-extension-firefox-<version>.zip` | Firefox Add-ons. Unsigned, so Firefox installs it only as a temporary add-on |
| `xenon-sync-extension-source-<version>.zip` | Reviewers at Mozilla and Opera, who rebuild the packages |
| `xenon-sync-extension-<version>.json` | Store submissions, the website, and where each store is with this version |
| `SHA256SUMS` | Checking the ZIP files: `shasum -a 256 -c SHA256SUMS` |

The command stops when a package differs from
[`targets.ts`](../extension/targets.ts) or
[`store/listing.json`](../extension/store/listing.json), or when the source
archive does not rebuild both packages file for file. The same commit, version
and origins give the same bytes on macOS and Linux.

The JSON file has `schema` 1. `targets` gives each package's file, SHA-256, size,
manifest version, minimum browser version, allowed handoff sites, capabilities and
[`stores`](#store-states). `browsers`
is the coverage of [`browsers.md`](browsers.md). `listing` has the store text,
with the name and summary in every language, the reasons for the permissions and
the reviewer notes with this release's values. Screenshots for each store come
from the [design check](../CONTRIBUTING.md#extension).

An installed copy updates in place and keeps its account only while:

- the add-on ID stays `sync@xenonbrowser.com` and each store keeps its one item
- the required permissions stay the same: a new one turns the extension off in
  Chromium browsers until the person accepts it
- the version goes up. A package of a prerelease has its release's number, so
  never upload one to a store

## Extension stores

Only [`extension-stores.yml`](../.github/workflows/extension-stores.yml) talks to
the stores. A stable release calls it to submit. Started by hand, it only reads.
A prerelease goes to no store.

| | Chrome Web Store | Firefox Add-ons (AMO) | Opera Add-ons |
|---|---|---|---|
| First submission | by hand | by hand | by hand |
| Updates | the release uploads and submits | the release uploads and submits, with the source | by hand, no API |
| After the review | staged, until someone publishes it by hand | public by itself | Opera's moderators publish it |

### Store states

In the JSON file each store of a target has an `id`, a `state` and a `url`:

| `state` | This version |
|---|---|
| `built` | has a package. The store was not asked |
| `configured` | can be submitted: the store has the listing, and no submission of this version |
| `submitted` | was accepted by the store, which has not said more |
| `under-review` | waits for the store's review |
| `staged` | is approved, but it is not what the listing offers |
| `rejected` | was refused, or taken down |
| `public` | is what the listing offers. Someone who is not signed in could open it |

A tag, a GitHub release or a passed build says nothing about the stores. `url` is
`null` unless the state is `public`. For each store, the website takes the newest
release where it has a `url` and links to that, with the `capabilities` and
`browsers` of the same file: they are what a person gets there. A browser's
`without` lists what it cannot do. When no release has a `url`, there is no link
to show.

### Set up a store

1. **Submit the first version by hand**, from a stable release's files. The
   JSON file's `listing` has every text the forms ask for.
   - Chrome: the Chromium package, in the
     [developer dashboard](https://chrome.google.com/webstore/devconsole).
   - Firefox: the Firefox package and the source archive, in the
     [Developer Hub](https://addons.mozilla.org/developers/), listed on AMO.
   - Opera: see [Submit to Opera](#submit-to-opera).
2. **Add its extension ID** to [`targets.ts`](../extension/targets.ts), for
   Chrome and Opera. Firefox's is there already.
3. **Fill in the protected environment**, `chrome-web-store` or `firefox-amo`
   (Settings → Environments). Each has a required reviewer and accepts
   deployments from `main` only. Keep no copy of a secret at repository level.

   | Environment | Secrets | Variables |
   |---|---|---|
   | `chrome-web-store` | `CHROME_SERVICE_ACCOUNT_KEY`, `CHROME_PUBLISHER_ID` | `CHROME_EXTENSION_ID`, `STORE_SUBMISSIONS` |
   | `firefox-amo` | `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` | `STORE_SUBMISSIONS` |

   `CHROME_SERVICE_ACCOUNT_KEY` is the JSON key of a
   [service account](https://developer.chrome.com/docs/webstore/service-accounts)
   that the publisher account lists, in a Google Cloud project with the Chrome Web
   Store API on. AMO's keys are under Developer Hub → Tools → Manage API Keys.
4. **[Read the store back](#read-the-stores-back).** It proves the credentials
   without sending anything.
5. **Switch submissions on**: set `STORE_SUBMISSIONS` to `enabled` in that
   environment, never for the repository or organization, which would switch on every
   store. With any other value a release skips the store, says so in a notice
   and leaves its state at `built`.

Each release then waits for an approval per environment before a store job
starts. The job checks the version, the add-on ID and the SHA-256 of every
package against the JSON file, and stops when a setting is missing or the ID
in `targets.ts` is not the environment's.

### After a release

- **Chrome**: when the review is over, the state is `staged`. Press **Publish**
  in the developer dashboard within
  [30 days](https://developer.chrome.com/docs/webstore/update/). After that the
  submission becomes a draft again.
- **Firefox**: AMO signs and publishes the version once it accepts it. A person
  can still review and reject it later.
- **Opera**: [submit it by hand](#submit-to-opera).

Then read the stores back.

### Submit to Opera

Opera has no API for submissions, and nothing here signs in for you.

1. Download the Chromium package, the source archive, the JSON file and
   `SHA256SUMS` from the GitHub release, and run
   `shasum -a 256 --ignore-missing -c SHA256SUMS`.
2. Sign in at [addons.opera.com/developer](https://addons.opera.com/developer/)
   and upload the Chromium package: a first version with the
   [upload form](https://addons.opera.com/developer/upload/), a later one from the
   extension's own page there.
3. Fill in the form from `listing` in the JSON file. The code is minified, so give
   the moderators `reviewerNotes` and the address of the source archive on the
   GitHub release.
   [Opera's guidelines](https://help.opera.com/en/extensions/publishing-guidelines/)
   say what they check.
4. Dispatch `extension-stores.yml` with `opera` set to `under-review`, and again
   when the developer page says something else.

### Read the stores back

Dispatch `extension-stores.yml` on `main` with the released tag:

```sh
gh workflow run extension-stores.yml --ref main -f tag=v1.2.3
```

It asks Chrome, with read-only access, and AMO how that version stands, and
replaces the JSON file of the GitHub release. It never submits. Both environments
ask for approval first. A store without its settings keeps its state.

For Opera, add what its developer page says: `-f opera=under-review`. `public`
also needs `-f opera_url=https://addons.opera.com/en/extensions/details/<name>/`,
and is refused unless that page opens and shows the extension's name and the version.

Runs for one version wait for each other. If replacing the JSON file fails, the
release can be left without it. Put back the copy the run kept:

```sh
gh run download <run ID> --name xenon-sync-extension-manifest
gh release upload v1.2.3 xenon-sync-extension-1.2.3.json --clobber
```

Do this after a review ends, after publishing in Chrome's dashboard, and after a
rollback or takedown. Then read the release the website links to as well.

### When a store job fails

No tag is created, and the images stay published. A store that accepted the
version keeps it.

- **A failed request, a timeout or a missing setting**: fix it and re-run the
  failed jobs of the same run within 30 days, while it still has the packages. They
  are not built again. A version the store already has is not sent again.
- **The store rejected the version**: fix the cause and release the next version.
- **AMO has the version with other files**: someone uploaded it by hand from
  another build. Release the next version.
- **You want the release without that store**: set `STORE_SUBMISSIONS` to `disabled`
  in its environment and re-run the failed jobs.

### Roll back

No store takes a lower or used version number, so a rollback needs a new one. The
next release must be higher than it.

- **Chrome**: use [Rollback](https://developer.chrome.com/docs/webstore/rollback)
  in the developer dashboard. The previous version is public again without a
  review, and pending and staged submissions are discarded. A version that is only
  staged needs no rollback: cancel it in the dashboard.
- **Firefox**: use
  [Rollback to a previous version](https://extensionworkshop.com/documentation/publish/version-rollback/)
  in the Developer Hub. Only the approved version before the current one is
  offered. Versions waiting for review are disabled.
- **Opera**: release a fixed version and submit it.
- **Every store**: a revert on `main` and a new release also works.

Afterwards read back the version you withdrew, so that its link goes away.

## Deploy the managed service

Hosted deployments and version releases are independent: a release deploys
nothing to the managed service, and a deployment needs no tag.

1. Vercel deploys each commit of `main` to staging, and `deploy-staging.yml`
   records it.
2. Check that commit on staging.
3. Promote it: dispatch `promote-production.yml` with its full SHA from
   Pipeline. It refuses a commit that CI has not passed or staging has not
   deployed.

See [automated deployments](deployment.md#automated-deployments) for the
credentials and what to do after a failure, and
[account portal](deployment.md#account-portal) for the deployment order.

## First container publication

GitHub Container Registry defaults new packages to private. After the first
image push under a new owner, a package administrator must open **Package
settings** for both [xenon-sync-server](https://github.com/xenonbrowser/sync/pkgs/container/xenon-sync-server)
and [xenon-sync-web](https://github.com/xenonbrowser/sync/pkgs/container/xenon-sync-web)
and set **Change visibility** to **Public** for each.

Before announcing prebuilt images, use a clean Docker host without registry
credentials or a credential helper. Use `docker-compose.prod.yml` from the
exact release commit and an isolated [Compose configuration](installation.md#configure-the-secrets-options-a-to-d).
Set `XENON_SYNC_VERSION` in `.env` to the exact published tag without its
leading `v`. Clear the shell override and inspect the resolved images.

```sh
unset XENON_SYNC_VERSION
docker compose --env-file .env -f docker-compose.prod.yml config --images
```

Compare the complete server and web references, including the registry,
owner and package names, with the [expected image pair](installation.md#start-prebuilt-services)
for that release. A matching tag on the old namespace does not count.
Stop on any mismatch. Run the pull in the same directory and shell.

```sh
docker compose --env-file .env -f docker-compose.prod.yml pull --policy always server web
```

Record the release commit, both full `ghcr.io/xenonbrowser/` image references
including tags, and each successful anonymous pull. If either fails, defer
prebuilt deployments and Portainer upgrades. Leave existing prebuilt stacks
on their current version. New source installations and existing source
deployments can still [build the matching release tag](installation.md#b-docker-compose-built-from-source)
with a checkout and build tools.

## One-time repository setup

1. Set up each [extension store](#set-up-a-store).
2. In Settings → Code security, enable **private vulnerability reporting**
   (the link in [`SECURITY.md`](../SECURITY.md) depends on it).
3. In Settings → Branches, add a **protection rule for `main`** that requires
   pull requests and two status checks: `CI Gate` from `ci.yml`, which passes
   when every suite the change selected passed, and `release-freeze`.

## Pinned dependencies

Every third-party GitHub Action is pinned to a full commit SHA, with a
trailing comment naming the release. Nothing updates these pins automatically:
to move one, replace the SHA with the commit of the new release tag and update
the comment together. Base images in the Dockerfiles and compose files are
pinned by digest, with the tag kept for readability; refresh a digest with
`docker buildx imagetools inspect <image:tag>`.
