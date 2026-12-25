# Releasing Xenon Sync

This guide is for maintainers. It describes how a release is built and
published, and the one-time repository setup the pipeline depends on. If you
are deploying a server, see [`deployment.md`](deployment.md) instead; for why
the pipeline is shaped this way, see
[`security.md`](security.md#8-release-pipeline).

## Publish a version

Dispatch the Release workflow on main with the version tag and optional commit SHA. Preflight pins that commit and looks up each CI suite (`server`, `extension`, `web`, `js`) that a push or manual run of `ci.yml` already passed on it. The workflow runs every other suite on that commit, and any failure stops the release before anything publishes or is tagged. It then publishes the multi-architecture server and web images, and builds the Chromium and Firefox packages. The workflow sets the managed service's two origins once, for both packages and for the note that tells Mozilla's reviewers how to rebuild the Firefox one, and `extension/scripts/check-origins.mjs` stops the release when a package lacks either or names an address the script does not list. Stable releases submit to the configured store listings. The final release job creates the tag and attaches the packages. Prerelease images use versioned tags only.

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

Publishing to the Chrome Web Store is a separate job that holds the store
credentials, so it should be protected:

1. **Create the `chrome-web-store` environment** (Settings → Environments →
   New environment). Add **required reviewers** (yourself and any
   co-maintainer) so a publish waits for an explicit approval, and restrict
   **deployment branches** to `main`.
2. **Put the Chrome secrets in that environment** (Environment secrets):
   `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, `CHROME_REFRESH_TOKEN`,
   `CHROME_PUBLISHER_ID`, `CHROME_EXTENSION_ID`. Then **delete any
   repository-level copies** so no other job can read them. The publish job
   skips itself while `CHROME_EXTENSION_ID` is unset, so releases keep working
   before this is set up. The store item must already exist from a manual first
   submission; the API can only publish updates to it.
3. **Create the `firefox-amo` environment** the same way, with the AMO API
   keys (addons.mozilla.org Developer Hub → Tools → Manage API Keys) as
   environment secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`. The publish job
   skips itself while `AMO_JWT_ISSUER` is unset. The add-on must already exist
   on AMO from a manual first upload; the job only adds versions to it.
4. In Settings → Code security, enable **private vulnerability reporting**
   (the link in [`SECURITY.md`](../SECURITY.md) depends on it).
5. In Settings → Branches, add a **protection rule for `main`** that requires
   pull requests and two status checks: `CI Gate` from `ci.yml`, which passes
   when every suite the change selected passed, and `release-freeze`.

## Pinned dependencies

Every third-party GitHub Action is pinned to a full commit SHA, with a
trailing comment naming the release. Nothing updates these pins automatically:
to move one, replace the SHA with the commit of the new release tag and update
the comment together. Base images in the Dockerfiles and compose files are
pinned by digest, with the tag kept for readability; refresh a digest with
`docker buildx imagetools inspect <image:tag>`.
