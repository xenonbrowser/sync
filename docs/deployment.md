# Xenon Sync Deployment

For the hosted profile, see [Managed accounts](#managed-accounts).
The self-hosted instructions cover running and operating a Xenon Sync server: deployment
topologies, the reverse proxy, configuration, backups and day-to-day
operations. The step-by-step install, including the choice between prebuilt
images, building from source, Portainer and a non-Docker install, is in the
[installation guide](installation.md).

## Managed accounts

Keep public registration closed. The managed target is a separate Convex
Cloud deployment. It does not connect to the Compose stack, an operator's
machine, a private network, SQL, or a notification relay. Never point a
custom installation at the managed database or copy accounts between them.
Cloud provisioning, DNS changes and opening registration are separate
operator decisions.

### Configuration

Use [the deployment template](../hosted/.env.example) for a dedicated
Convex environment. An operator with deployment access sets these in
the Convex dashboard, separately from the CLI's local project selection.
For the public site use the account portal's host, `account.xenonbrowser.com`,
as `XENON_RP_ID`.
The template deliberately uses a test domain. Use separate credentials
and deployments for staging and production. Keep deploy credentials out
of the web build, tests and repository.

| Setting | Default and effect |
| --- | --- |
| `XENON_RP_ID` | Required lowercase DNS hostname. Account HTTP actions reject missing or invalid configuration. |
| `XENON_REGISTRATION` | Closed unless exactly `true`. Rechecked at account creation. Closing it preserves existing sign-in. |
| `XENON_MAX_ACCOUNTS` | 1,000 accounts across the deployment. |
| `XENON_SIGNUP_ALLOWANCE` | 100 cumulative public enrollments. Keep below account capacity to reserve headroom. |
| `XENON_MAX_DEVICES` | 8 enrolled devices per account, maximum 100. Grant expiry stops access. Removing the enrollment releases the slot. |
| `XENON_REQUESTS_PER_MINUTE` | 120 account POSTs per shared window, maximum 1,000. |
| `XENON_ACCOUNT_BYTES`, `XENON_GLOBAL_BYTES` | 10 MiB per account and 1 GiB total for charged resources. These include the 256-byte cleanup reservation per live replicated object and exclude provider overhead. Accounts lease global bytes in 32 KiB slabs and keep at most two slabs unspent. |
| `XENON_ACCOUNT_RECEIPTS`, `XENON_GLOBAL_RECEIPTS` | 100,000 receipt slots per account and 10,000,000 across the deployment, including one cleanup slot per live object. Accounts lease global receipts 256 at a time. |
| `XENON_DEVICE_BURST`, `XENON_DEVICE_REFILL_PER_SECOND` | 120 calls, maximum 100,000, refilled at 2 a second, maximum 1,000: one token bucket per account for its devices' `sync:append`, `sync:compact` and `points:begin`, `points:chunk` and `points:publish`. A call over the limit is refused with `rate_limited`. |
| `XENON_ACCOUNT_POINT_BYTES`, `XENON_ACCOUNT_POINTS`, `XENON_PINNED_POINTS` | 10 MiB, 50 points and 5 pinned points per account for restore points, a budget apart from replication. Their bytes, open uploads and bytes awaiting removal also count toward `XENON_GLOBAL_BYTES`. |
| `XENON_POINT_RETENTION_DAYS` | 90. Unpinned restore points older than this are removed, never an account's newest. |
| `XENON_CHUNK_BYTES` | 1 MiB per uploaded chunk, maximum 4 MiB. A point has at most 64 chunks. |
| `XENON_BACKUP_RETENTION_DAYS` | 35. Set it to at least the provider's backup retention. Deletion fences are kept this long after the change, and an erased account's until its erasure has finished. |
| `XENON_EMAIL_KEYS` | Unset disables optional email. Comma-separated `version:secret` pairs, newest first, each secret at least 32 random bytes in unpadded base64url. Treat as a credential. |
| `XENON_RESEND_API_KEY`, `XENON_EMAIL_FROM` | Unset disables optional email. A sending-only Resend key and the verified sender, for example `Xenon Account <account@xenonbrowser.com>`. |
| `AUTH_APPLE_CLIENT_ID`, `AUTH_APPLE_TEAM_ID`, `AUTH_APPLE_KEY_ID`, `AUTH_APPLE_PRIVATE_KEY` | All eight `AUTH_*` variables must be defined; set an unused provider's to an empty string. Empty disables Sign in with Apple. Services ID, Team ID, Key ID and PKCS#8 private key for `https://<deployment>.convex.site/oauth/apple/callback`. |
| `AUTH_GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_CLIENT_SECRET` | All eight `AUTH_*` variables must be defined; set an unused provider's to an empty string. Empty disables Google sign-in. OAuth 2.0 Web client credentials for `https://<deployment>.convex.site/oauth/google/callback`. |
| `AUTH_GITHUB_CLIENT_ID`, `AUTH_GITHUB_CLIENT_SECRET` | All eight `AUTH_*` variables must be defined; set an unused provider's to an empty string. Empty disables GitHub sign-in. OAuth App credentials for `https://<deployment>.convex.site/oauth/github/callback`. |
| `XENON_POSTHOG_KEY`, `XENON_POSTHOG_HOST` | Unset disables aggregate reporting. The project API key and HTTPS ingestion origin of a PostHog Cloud project used only for this deployment. Daily totals are still counted and expire after 14 days. See [aggregate reporting](analytics.md). |

#### Optional email

Codes are sent through Resend in the request that asks for them. Before
enabling email, verify the sending domain and its live privacy settings:
open and click tracking off, no marketing audience or contact sync, and the
provider's log and retention periods recorded in the published inventory.
Messages have a text and an HTML version with no links or remote content; the
logo is attached. A request for a code answers the same whether or not it was
sent; the deployment log names a refusal by its status. Never reuse the sender for feedback,
payments or newsletters. Disabling email (unsetting the transport) keeps
stored fingerprints. Rotate lookup keys as in
[encryption §10.1](encryption.md#hosted-account-implementation): add the
new version first, then remove the oldest once its remaining users have
signed in or can attach their address again.

To replace the Resend key, create a second sending-only key, set
`XENON_RESEND_API_KEY`, confirm that a code arrives, then delete the old key.

#### Social sign-in

Apple, Google and GitHub are each optional and mounted through
`@convex-dev/auth` at `https://<deployment>.convex.site/oauth/<provider>/callback`.
Register that exact callback URL in each provider's developer console.
The service stores only the provider's opaque subject identifier linked to the
random account ID and discards profile attributes and provider tokens after
verifying the callback. New accounts from social sign-in follow
`XENON_REGISTRATION` and the signup allowance; existing accounts keep signing
in when registration is closed.

Disabled providers (with empty `AUTH_<PROVIDER>_*` variables) return
`503 unavailable` before touching the OAuth component. For enabled providers,
note that `@convex-dev/auth@2.1.0` does not sweep expired OAuth
`authorizationRequests` (10-minute TTL) or `tickets` (2-minute TTL) rows inside
its provider components (unlike passkey ceremonies and email challenges, which
are swept); `oauth/begin` requests remain bounded by `XENON_REQUESTS_PER_MINUTE`,
and expired rows hold only SHA-256 hashes, redirect URLs, and encrypted ticket
payloads.

To replace a provider credential, keep the old one valid until a sign-in with
the new one succeeds:

1. Create the new credential next to the old one. Google allows two client
   secrets per client, a GitHub OAuth app allows several, and Apple allows two
   Sign in with Apple keys per primary App ID.
2. Set `AUTH_GOOGLE_CLIENT_SECRET` or `AUTH_GITHUB_CLIENT_SECRET`. For Apple
   set `AUTH_APPLE_KEY_ID` and `AUTH_APPLE_PRIVATE_KEY` together, on every
   deployment that uses the key.
3. Sign in through that provider on each changed deployment.
4. Disable the Google secret, delete the GitHub secret or revoke the Apple key
   you replaced.

If a credential leaked, revoke the old one first. Sign-in with that provider
fails until step 2 is done; other sign-in methods keep working.

Each accepted operation consumes a receipt for the namespace lifetime.
Monitor receipt headroom independently of payload bytes. A full budget
still permits exact retries and reserved cleanup. Check provider capacity
before increasing the limits. Deleting receipts invalidates replay proof.

Use positive decimal integers for limits. Lowering capacity prevents new
admissions above it and preserves existing records. Monitor the shared
request budget and cleanup backlog. One caller can consume the whole
window. Before opening registration, configure provider ingress controls
and verify that they do not retain request identifiers. The service does
not use caller-supplied network headers to decide who gets a new budget.

The allowance limits how much capacity public signup can consume. One
person can hold several passkeys and consume that entire allowance. Review
aggregate usage before raising it in controlled increments. Reopening
registration, waiting for a new rate window or raising the account cap
does not replenish the allowance. Existing accounts retain sign-in.
Preserve the cumulative counter through recovery. Where only an earlier
account count exists, it serves as the starting count.

For an authorized rollout, validate the selected project and environment,
apply the reviewed `hosted/convex` bundle from the hosted workspace with
registration closed, then check the version query and closed-registration
response. Validate successful enrollment only with disposable staging
data. On a failed update, keep registration closed and restore a compatible
known-good bundle and settings. Never roll back a database just to roll
back code.

### Domains and capacity

Use the account website's exact HTTPS origin for web ceremonies. The
relying party ID is its hostname, without a scheme, port or path. Keep it
stable across backend upgrades. Configure the Convex deployment URL and
HTTP actions endpoint separately from that identity. A preview site must
use an isolated deployment and its own relying party. Never add wildcard
origins to accommodate previews.

For Apple clients, configure the same relying party in AuthenticationServices
and the signed app's `webcredentials:<rp-id>` associated domain. Serve
`/.well-known/apple-app-site-association` over HTTPS on that domain with
only approved application identifiers in `webcredentials.apps`. The portal's
build [writes that file](#xenon-browser-sign-in). Verify
both sides of [Apple's association](https://developer.apple.com/documentation/authenticationservices/supporting-passkeys)
before enabling native sign-in. An application identifier alone cannot
authenticate a request.

Before admitting traffic, check the deployment's [Convex limits](https://docs.convex.dev/production/state/limits)
and spending controls. Budget for peak request volume, function calls per
ceremony, transaction retries, cleanup, database I/O, indexes and backup
storage. A document is limited to 1 MiB and a transaction to 16 MiB each
of reads and writes. Set application limits below provider capacity. Alert
on aggregate refusals, contention and cleanup lag. Check infrastructure
log retention and access separately from application storage. Keep request
bodies, authorization headers and individual activity out of diagnostics.

#### Custom Convex domains

A deployment on a Convex plan with custom domains can answer on names of your
own. Then use them wherever this guide writes
`https://<deployment>.convex.site` (HTTP actions, for example
`https://auth.xenonbrowser.com`) or `https://<deployment>.convex.cloud`
(functions and subscriptions, for example `https://sync.xenonbrowser.com`).
Give staging its own names.

1. Add both domains in the deployment's settings. For each, create a DNS-only
   CNAME to `convex.domains` and the TXT record Convex shows, named
   `_convex_domains.<name>`. Wait until both are verified.
2. Register `https://<http-actions-domain>/oauth/<provider>/callback` with each
   enabled provider and keep the previous callback. A GitHub OAuth app holds one
   callback URL, so change that one during step 3.
3. Make the domains the deployment's defaults. They become `CONVEX_SITE_URL`,
   which builds the OAuth callbacks, and `CONVEX_CLOUD_URL`, which issues and
   verifies session tokens.
4. Deploy `hosted/` again so the token verifier takes the new issuer. Changing
   the functions domain ends every session, so do it before opening
   registration.
5. Change `VITE_XENON_ACCOUNTS_URL` in Vercel and deploy the portal again; it
   takes the new functions domain from Convex. Rebuild the extension packages
   with the new `VITE_XENON_ACCOUNTS_URL` and `VITE_XENON_DEPLOYMENT_URL`. For
   the managed service, both are set in `.github/workflows/release.yml`.
6. Sign in with every enabled method, then remove the previous callbacks.

#### Prelaunch resource checks

The default 100 cumulative signups at 10 MiB each can consume 1,000 MiB
before restore points and other charges. The shared 1 GiB budget can
therefore stop admission of writes before every account fills its own
quota. The 10 million receipt slots and the device limit are independent.
Provider storage also includes metadata, indexes and backup copies.
The 120 account requests per minute share one budget. Do not size email
delivery from that number. Check the mail team's daily and monthly limits
separately before enabling it.

In each deployment review `npx convex deployment usage --json` and
`npx convex deployment usage-limits list --json` with the explicit
`--deployment` selector. A daily warning at 40,000 function calls is a
prelaunch signal, not a hard cap. Convex counts
every run of a job, every function an action calls and every update of a
subscription. With no users, a deployment the status page checks makes about
1,650 calls a day, nearly all of them those checks. One it does not check,
such as staging, makes about 25. A connected browser adds 2 calls an hour
while nothing changes. Check delivery with a temporary staging warning just above current usage and
remove it after receipt. Review
[team allowances](https://www.convex.dev/pricing), database I/O, egress,
actions, storage, backup growth and failed jobs before raising admission.
Verify cleanup lag and the independent ledger checkpoint separately.

### Account portal

The account portal is the dashboard's hosted build (`web/src/hosted/`). It
manages passkeys, email, devices, restore point metadata, export and
deletion. It never creates, holds or asks for a key or a recovery kit; it
hands that work to an installed client
([protocol §18.2](protocol.md#hosted-portal-handoff)). Its Vault page shows
the synced data and that browser's own bookmarks and tabs, which the client
sends only after the user approves there.

One Vercel project, connected to this repository, serves the portal at
`https://account.xenonbrowser.com` and its staging copy at
`https://account-staging.xenonbrowser.com`. Its build also deploys the
environment's Convex backend. [`web/vercel.json`](../web/vercel.json) sets the
install and build commands, the app route fallback, the security headers, the
caching (none for pages, a year for fingerprinted `/assets/`) and that Git
deploys only `main`.

The build runs [`deploy-vercel.sh`](../web/scripts/deploy-vercel.sh), which
stops at the first failure:

1. Type-check `hosted/`, and `hosted/ledger/` if its key is set.
2. Build the portal (`pnpm run build:hosted`), without any deploy key.
3. Deploy the [deletion ledger](#independent-deletion-ledger) if its key is set.
4. Deploy the account service.

Vercel publishes the portal once the build has succeeded, so the service is
never older than its portal, and a portal that does not build changes nothing.

To set up the project:

1. Set the root directory to `web`, include source files outside it, and turn
   off the skipping of unaffected projects. A change in `hosted/` alone is
   outside the portal's dependencies and would otherwise deploy nothing.
2. Create a custom environment named `staging` whose branch tracking follows
   `main`, and give it the staging domain.
3. Set the production branch to `vercel-production`, a name nobody pushes to.
   While it is `main`, every merge deploys to production; promotions build
   commits of `main` whatever this setting says. Vercel offers the setting only
   for a connected repository and a branch that exists, so connect it before
   you add Production's deploy keys, create the branch, save the setting and
   delete the branch again.
   In the same Git settings, turn on `repository_dispatch` events. Without them
   Vercel deploys to staging and tells no one, so no commit can be promoted.
4. Set these variables separately for `staging` and Production:

   | Name | Value |
   | --- | --- |
   | `CONVEX_DEPLOY_KEY` | Deploy key of the environment's account deployment. |
   | `CONVEX_LEDGER_DEPLOY_KEY` | Optional. Deployment-scoped key of its [deletion ledger](#independent-deletion-ledger). Unset skips the ledger. A project key or one of the account deployment is refused. |
   | `VITE_XENON_ACCOUNTS_URL` | The account deployment's HTTP actions origin, for example `https://<deployment>.convex.site`, with no path. |
   | `XENON_APPLE_APP_ID` | Optional. The app that may [sign in natively](#xenon-browser-sign-in): `<team ID>.dev.kil.xenon`. |

   Save both keys as Sensitive variables.

   The portal keeps a WebSocket to the account deployment for live updates.
   Convex gives the build that address as `VITE_XENON_DEPLOYMENT_URL`, so it is
   not a variable to set. The build fails without two valid HTTPS origins and
   pins them in the page's `connect-src` policy, which narrows the header's
   `https:` and `wss:`.
5. Set each account deployment's `XENON_RP_ID` to its portal's host.
6. Leave Vercel Web Analytics, Speed Insights and toolbar injection off.
   The portal sends nothing to a third party.

Pull requests get no preview. One would need its own Convex deployment and
relying party.

The production backup schedule is daily with File Storage and 7-day
retention. The 35-day deletion fence is independent of the provider
schedule. Unpinned restore points use a separate 90-day policy. When
changing these policies, update the public policy and launch site along
with `hosted.backups` and `hosted.privacy.provider` in every locale of
`web/src/i18n/locales/` in the same release. `pnpm --dir web run design:check` builds the portal and serves
it under `vercel.json` against a synthetic account service and a synthetic
installed client, so the configuration is checked without a deployment.

### Xenon Browser sign-in

Xenon Browser signs in with a passkey, Apple, Google or GitHub on the portal's
host ([protocol §18.2](protocol.md#sign-in-in-xenon-browser)). iOS allows that
only if the host names the app in `/.well-known/apple-app-site-association`.

Set `XENON_APPLE_APP_ID` in each Vercel environment to the app's identifier,
`<team ID>.dev.kil.xenon`. The team ID is the ten characters shown under
Membership details in the Apple developer account. The portal's build writes
the file with that one app under `webcredentials` and nothing else. The value
is public. Without it the build writes no file and the path answers 404. The
build fails if the value is not a single app identifier. The self-hosted
dashboard never contains the file.

After the deployment, check the live file:

```sh
curl --silent --show-error --dump-header - https://<account host>/.well-known/apple-app-site-association
```

Expect status 200 from the first response, `content-type: application/json`, no
`location` header, and exactly:

```json
{"webcredentials":{"apps":["<team ID>.dev.kil.xenon"]}}
```

A 401 or a redirect to `vercel.com` means that Deployment Protection still
covers the site. Apple then cannot read the file, and native sign-in cannot work until it
is off for this host. iPhones get the file from Apple's cache, which can lag
behind a change. See what Apple has:

```sh
curl --silent --show-error https://app-site-association.cdn-apple.com/a/v1/<account host>
```

Then sign in on a real device with each method. The automated tests run the
requests and the callback, and cannot run Apple's association check.

### Xenon Accounts in the extension

The extension offers Xenon Accounts only in a package built with both origins.
Released packages are built with the managed service's,
`https://auth.xenonbrowser.com` and `https://sync.xenonbrowser.com`, and always
offer your own server beside it. For a service of your own, build the packages
yourself:

```sh
export VITE_XENON_ACCOUNTS_URL=https://<deployment>.convex.site
export VITE_XENON_DEPLOYMENT_URL=https://<deployment>.convex.cloud
pnpm --dir extension run build && pnpm --dir extension run build:firefox
```

The first is the portal's own setting, the second serves the functions and
subscriptions of the same deployment. Each must be an HTTPS origin; with either
one missing or invalid the popup asks for a server directly. A package contacts
neither origin before the user chooses Xenon Account.

### Status page

The public status page, `status.xenonbrowser.com`, has its own repository,
[`xenonbrowser/status`](https://github.com/xenonbrowser/status). Nothing here
builds or deploys it. Every minute it has production
[check itself](#service-health), with one call. Every 10 minutes it also reads
the sign-in methods, since sign-in has an origin of its own.

### Service health

The managed service checks itself whenever the status page asks it to, and
never by itself. `GET /health` on the HTTP
actions origin, for example `https://<deployment>.convex.site/health`, answers
with the latest results and starts no check:

```json
{ "sign-in": "up", "sync": "up", "storage": "up", "email": "up" }
```

It needs no credential or `Origin`, and answers `200` whatever the states are.
Any other answer means the deployment could not read its results, so treat all
four parts as down.

The status page starts a check with the public mutation `health:tick`, which
does nothing without the right `key`. One call checks everything, because
Convex bills each: it finds and removes what the call before left behind, and
leaves the same for the next. To turn the checks on, generate 32 random bytes
as unpadded base64url. Set them as `XENON_HEALTH_KEY` in the deployment, then
as `HEALTH_KEY` in the status page. Without the key, as on staging, nothing is
checked, no check messages go out and `/health` reports every part down.

| Argument | Meaning |
| --- | --- |
| `key` | `XENON_HEALTH_KEY`. Any other value returns null. |
| `before` | The `left` of the call before. Leave it out when there is none or it is older than 30 minutes. Send that call's `token` as the bearer token of the request. |
| `down` | `sign-in` after Convex refused that token with 401, and repeat the call without it. `storage` when the call failed with and without `before`, and repeat it once more. |

It returns `{token, left, health}`. `health` lists `{component, state, until}`.
Count a part as down when its `until` has passed or it is missing.

| Part | Runs | Does |
| --- | --- | --- |
| `sign-in` | Every call | Stores and uses up a passkey challenge and opens a session, all rolled back. The next call has Convex accept its access token. |
| `sync` | Every call | Writes a synthetic change, which the next call reads back and removes. |
| `storage` | Every call | Stores a 1 KiB file, which the next call reads back, compares and deletes. |
| `email` | Every hour | Sends a code message to `delivered@resend.dev`, Resend's test address. Runs again within 6 minutes while email is down, and once when account codes start to fail. |

- `up`: the last check passed.
- `degraded`, only for `email`: the check passed, but Resend refused or did not
  answer at least two account codes since the check before it. A code that
  Resend calls invalid, for example to an address that cannot exist, does not count.
- `down`: the check failed, for email twice in a row, or its last result is older
  than three minutes, or three hours for email. Unset email settings also count as `down`.

The deployment log names the step that failed and never the provider's text.
The checks use no account, count in no [total](analytics.md) and spend no
request or storage allowance. The check messages do count toward
the Resend account's quota, which they share with the account codes. That is 24
a day while email works, of 100 on Resend's free plan. It is more when codes
fail or email recovers, and most when Resend accepts messages but its answers
are lost: then up to two count every 6 minutes.

### Automated deployments

Vercel deploys each commit of `main` to staging. Production changes only when
someone promotes a commit. Two workflows record and check this; they follow
[Deployed by Vercel](https://github.com/MaudeCode/.github/blob/main/RELEASES.md#deployed-by-vercel).

| Workflow | Starts | Does |
| --- | --- | --- |
| [`deploy-staging.yml`](../.github/workflows/deploy-staging.yml) | when Vercel announces a deployment, or dispatched with a `sha` | records the commit Vercel deployed to staging, or has Vercel deploy that `sha` there |
| [`promote-production.yml`](../.github/workflows/promote-production.yml) | only dispatched with a `sha` | has Vercel build the commit's staging deployment again for production |

Both end with a smoke check: Convex answers `version:version`, and `SITE_URL`
serves the portal's page. Promotion first waits until the new deployment is the
one that address serves.

To promote a commit, dispatch `promote-production.yml` with its full SHA, from
Pipeline or the command line:

```sh
gh workflow run promote-production.yml --repo xenonbrowser/sync --ref main -f sha=<full commit SHA>
```

It refuses a commit that is not on `main`, that CI has not passed there, or that
no `Deploy Staging` job has recorded. Vercel deploys to staging without waiting
for CI, so a commit on staging can still be refused. Dispatch
`deploy-staging.yml` the same way to deploy a commit to staging again. Do not
promote in Vercel's dashboard: that skips these checks.

Production's Convex deployment changes during the promotion's build, not
before it. A failed build before the last step leaves both sites and both
account deployments as they were. Fix the cause and dispatch the same commit
again; every step is safe to repeat. Vercel's Instant Rollback restores the
portal and not Convex; [Rolling back](https://github.com/MaudeCode/.github/blob/main/RELEASES.md#rolling-back)
says what follows from that.

#### GitHub Environments

Two repository variables name the Vercel project: `VERCEL_PROJECT_ID`, and
`VERCEL_ORG_ID` for the team that owns it. Until `VERCEL_PROJECT_ID` is set, the
workflow skips every deployment Vercel announces.

Create the environments `hosted-staging` and `hosted-production` in the
repository settings and limit both to deployments from `main`. Each holds its
own values:

| Name | Kind | Value |
| --- | --- | --- |
| `VERCEL_TOKEN` | secret | Vercel access token limited to the portal's project. Vercel cannot limit it to one environment. |
| `VERCEL_ACCOUNT_BYPASS_SECRET` | secret, optional | Vercel Deployment Protection bypass secret for the account portal while Vercel Authentication is enabled pre-launch; remove once public. |
| `CONVEX_CLOUD_URL` | variable | Convex deployment URL, `https://<deployment>.convex.cloud` or its custom domain. |
| `SITE_URL` | variable | Public origin of the account portal. |

- Give `hosted-staging` no required reviewers: every deployment Vercel
  announces from `main` runs in it.
- The deploy keys belong to Vercel's environments, not to these.

### Independent deletion ledger

Use a separate non-default Convex deployment for each account environment.
The account deployment pushes its deletion and revocation records to this
ledger every six hours. An account restore must never replace the ledger.
Keep access to both deployments limited to recovery operators. Use the same
region as the account service. Do not enable backups or log drains on the
ledger. Only authenticated writes are available over HTTP.

1. From `hosted/`, create a named deployment with
   `npx convex deployment create <team>:<project>:ledger --type prod --region aws-us-east-1`.
   Omit `--default`. Confirm the project, reference and cloud hostname.
2. Run `node_modules/.bin/tsc --noEmit -p ledger/convex/tsconfig.json`.
   Deploy from `hosted/ledger/` with `../node_modules/.bin/convex deploy --codegen disable --typecheck disable`.
   Supply a **deployment-scoped** `CONVEX_DEPLOY_KEY` by reference for that
   ledger only. A project default would target the account service. The
   separate type check uses the parent workspace's TypeScript installation.
   Revoke a one-use deployment key immediately after the push.
   [The portal's build](#account-portal) then repeats both steps with the
   environment's `CONVEX_LEDGER_DEPLOY_KEY`.
3. Generate a fresh 32-byte unpadded base64url secret per pair. Set
   `XENON_LEDGER_KEY` on both via secret input. Set `XENON_LEDGER_ORIGIN`
   on the account deployment to the verified ledger HTTP actions origin
   (`https://<ledger-deployment>.convex.site`). Keep both absent on unpaired
   deployments. Never log or put the key in a command argument.
4. Run `npx convex run recovery:copyFences '{}' --deployment <account-deployment>`.
   From `hosted/ledger/`, use `../node_modules/.bin/convex run ledger:read '{"since":0,"cursor":null}' --deployment <ledger-deployment>`.
   Read only into a protected process. Verify a fresh `through` timestamp
   even when there are no IDs. A partial pass cannot advance it. Retry a
   failed pass in full. Check the source cron history and investigate any
   checkpoint older than one interval.
5. The receiver accepts the hosted 35-day window or shorter. It retains
   each kind and random ID with its change time and original expiry. Expired
   entries disappear from reads immediately and are swept once a day.
   Review this ceiling before lengthening backup retention.

### Incidents and restore

A user's restore point is encrypted bookmark content that only the user's
installed clients can open or roll back to. An operator backup is a
restricted disaster-recovery copy of the deployment. Neither replaces the
other, and no operator backup can recover a user's content key.

1. Close registration on overload. If authorization or data integrity is
   uncertain, isolate the deployment from traffic. Preserve the last known
   good code revision and configuration. Never fail over to a custom server.
2. The operator owns the backup schedule, access restrictions, retention
   and restore drills. Take a safety backup before a destructive restore.
   [Convex backups](https://docs.convex.dev/database/backup-restore) capture
   tables. Include file storage, or restore points come back without their
   bytes and read as `unavailable`. Keep code, environment configuration and
   job definitions separately. A backup does not restore scheduled work.
3. Stop writes. Run a final [ledger copy](#independent-deletion-ledger)
   before restoring. Verify the independent checkpoint covers the last
   accepted change. Leave copying disabled on the restore target. If the
   source is lost and coverage is uncertain, keep traffic blocked.
   Read every page of `ledger:read` since the backup cut and merge it
   with the reachable account deployment's record. On that deployment use
   `npx convex run recovery:ledger '{"since": <ms>, "cursor": null}'`
   against the deployment, passing each `cursor` back until `done`. It
   lists the IDs of deleted accounts, removed devices, accounts whose kit
   was replaced and accounts that were reset since `since`. Merge the pages
   into one record with the four arrays `erasedAccounts`, `revokedDevices`,
   `retiredKits` and `resetAccounts`. Pass only those four ID arrays to
   reconciliation, omitting pagination
   and checkpoint fields. Never put these IDs in an incident report.
4. Restore into an isolated deployment with registration closed. Apply the
   matching code and settings. Run
   `npx convex run recovery:reconcile '<record>'` with the record of every
   change since the backup's cut, repeating it until it prints `true`. It
   deletes erased accounts again, resets reset accounts, removes removed
   devices, clears superseded kits, discards every session, challenge,
   pairing and listener and resumes erasures the backup caught halfway.
   If the record is missing or uncertain, keep traffic blocked. Then verify
   credential bindings, counters, capacity and referenced files.
5. Verify expiry cleanup, sign-in and account isolation with disposable
   accounts before resuming traffic. Remove temporary copies under the
   retention policy. Every client signs in again. A device that rotated
   after the cut must pair again or recover with its kit.

#### What a backup keeps until it expires

A Convex backup holds every table: random account and device IDs, `@convex-dev/auth`
component tables (passkey public keys and counters, opaque Apple/Google/GitHub
subject bindings and hashed refresh tokens), session proof timestamps, keyed
email fingerprints, device verifiers and public keys, sealed wraps, kits and
labels, encrypted operations and snapshots, restore point metadata and
replay receipts. With file storage it also holds the encrypted restore
point chunks. A deleted, reset or removed item stays in every backup taken
before the change until that backup expires. Content stays encrypted under
keys the service never held, but the metadata above remains readable to
anyone with backup access. Publish the actual provider retention in the
privacy inventory and keep `XENON_BACKUP_RETENTION_DAYS` at least as long.

#### Restoration drill

Rehearse on a schedule and before launch, never against production data or
the production deployment. Create a separate dev deployment with
registration closed and disposable accounts that hold a restore point and
replicated records. Export it with file storage, then delete one account,
remove a device, replace a kit and record the ledger. Import the export
into a second fresh deployment, run the reconciliation and confirm that the
deleted account cannot sign in, the removed device and the old kit are
refused, the surviving account reads its point back byte for byte and the
next sweep removes the deleted account's stored bytes. Delete both drill
deployments afterwards. The hosted [erasure tests](../hosted/tests/erasure.test.ts)
run the same sequence in memory.

#### Evidence before launch

Keep traffic closed until each of these is recorded:

- the provider's backup schedule, retention and access list, with file
  storage included, and `XENON_BACKUP_RETENTION_DAYS` at least that long;
- a completed restoration drill with its reconciliation result;
- the ledger export job, where its record is kept and who can read it;
- a deletion on staging that finished: no rows or stored bytes left for the
  account, its fence present, no cleanup backlog after the next sweep;
- the provider's log retention and access, checked separately from storage.

## Topology and where data lives

To install, follow the [installation guide](installation.md): its
[quick start](installation.md#quick-start-one-container-with-sqlite) for one
container with SQLite, or [options A to E](installation.md#1-run-the-server)
for the PostgreSQL Compose stack. An existing deployment follows
[Updating and backups](installation.md#updating-and-backups) and keeps its
deployment method.

A self-hosted installation is one Rust server process with one database and
one file store, behind your TLS proxy:

| | One container (`docker-compose.standalone.yml`) | Compose stack (`docker-compose.yml`, `docker-compose.prod.yml`) |
| --- | --- | --- |
| Database | SQLite in `/data` on the `xenon-sync-data` volume | PostgreSQL 16 on the `xenonsync_postgres_data` volume |
| Encrypted snapshots and restore points | Files in `/data/files` | Rows in the database (`FILE_STORAGE=database`), unless [set otherwise](#file-storage) |
| Signing and backup keys | Created in `/data/secrets` | Your `.env` or stack settings |
| Scheduled backups | `/data/backups` | The `xenon-backup` volume, once `BACKUP_ENCRYPTION_KEY` is set |
| Ingress | The container on `127.0.0.1:8080` | `web` on `WEB_PORT` (5173) |

An **operator backup** is the database and file store at one moment, for
recovering the whole server ([Backups](#backups)). A user's **restore point**
is an encrypted copy of their bookmarks that their browsers make and roll
back to, and their **recovery code** is the only way back into an account
after a forgotten password. Neither replaces the other: a server backup
cannot open an account, and a restore point does not survive losing the
server.

For the Compose stack, database migrations run automatically on server
startup (`sqlx::migrate!`, versioned under `server/migrations/`), and three
services start: `postgres`, `server` (Rust API, internal-only — see below),
and `web` (the React dashboard, port 5173 by default).

> **HTTPS is required for anything but localhost.** The dashboard's session
> cookies are `Secure`, so a browser will not keep you signed in over plain
> HTTP; the extension refuses any Server URL that isn't `https://` (only
> `localhost`, `127.0.0.1` and `[::1]` may use `http://`); and over HTTP your
> sign-in would cross the network unprotected. The dashboard shows a warning
> banner when it is loaded over HTTP from another host. Terminate TLS at a
> reverse proxy in front of `web` (below).

`server` has no host port mapping and is only reachable from other
containers on the internal `xenonsync` docker network. `web`'s nginx
(`web/nginx.conf`) proxies `/api/*` to `server:8080` and serves the
dashboard's static assets for everything else, so `web` is the single
ingress point for both browsers and the extension.

Run one `server` process per database. Rate limits, the 30-second caches of
session and device validity, and WebSocket change notifications live in that
process's memory. With a second replica, each would apply its own rate limits,
a revocation made through one could keep working on the other for up to 30
seconds, and a device connected to one would only see changes uploaded through
the other at its next poll. Several replicas are neither supported nor tested.

## Deploying prebuilt images (Portainer, etc.)

Choose a published Xenon Sync version available on both the
[`ghcr.io/xenonbrowser/xenon-sync-server`](https://github.com/xenonbrowser/sync/pkgs/container/xenon-sync-server)
and [`ghcr.io/xenonbrowser/xenon-sync-web`](https://github.com/xenonbrowser/sync/pkgs/container/xenon-sync-web)
package pages. Pulling without signing in requires both packages to be
public. Maintainers must [verify anonymous pulls](releasing.md#first-container-publication)
after the first publication in a new namespace.

- **Existing installations** use the [upgrade procedure](installation.md#updating-and-backups)
  for their current setup. If either image is unavailable, leave the running
  deployment unchanged.
- **New Docker Compose installations** follow [option A](installation.md#a-docker-compose-with-prebuilt-images-recommended).
  Hosts with a Git checkout and build tools can instead use
  [option B](installation.md#b-docker-compose-built-from-source).
- **Portainer web editor installations** follow [option C](installation.md#c-portainer-or-another-stack-ui).
  Wait for both images to be available before deploying or updating a pasted stack.

For later operations, the examples below use `docker compose` for a source
checkout. For prebuilt images, use `docker compose -f docker-compose.prod.yml`
from the existing project directory, retaining any project name and override
files you used at installation.

Both images are multi-arch: they are published for `linux/amd64` and
`linux/arm64`, and Docker pulls the one matching the host, so the same compose
file works on x86 and ARM machines.

The web image's API base URL is compiled in at build time (see
`web/Dockerfile`), so this file can't override it via environment
variables — the published image already defaults to same-origin relative
paths, which is what nginx's `/api/*` proxy expects. If you need a
different API origin, you'll need to build your own `web` image with that
Vite build arg set, rather than using the published one.

Put a reverse proxy (Caddy, Nginx, Traefik, etc.) in front of `web` to
terminate HTTPS. Xenon Sync does not bundle TLS termination by default since
most self-hosters already run one; a minimal example Caddyfile:

```caddyfile
sync.example.com {
    reverse_proxy web:80
}
```

If your proxy is nginx, pass the client's scheme and address on, and raise
its request-size and timeout limits:

```nginx
location / {
    proxy_pass http://web:80;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    # the extension's WebSocket
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";

    # nginx's default request limit is 1 MB, far below the server's upload
    # limit (about 126 MiB), so large history uploads would fail with 413.
    client_max_body_size 150m;
    # keep long-lived WebSockets and slow snapshot downloads open
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

`web` adds `Strict-Transport-Security` to its responses only when it sees
`X-Forwarded-Proto: https`, so make sure your proxy sets it (Caddy does by
default). Otherwise set HSTS at the proxy.

### Real client IPs behind that reverse proxy

`web`'s nginx sits behind the TLS-terminating proxy above, so its TCP peer
is always that proxy, not the actual client. Left unhandled, `$remote_addr`
would be the proxy's own address for every request, and the backend's
per-client rate limiter (`server/src/middleware/client_ip.rs`) would put
every client behind it into one shared bucket — a few bad logins from any
one user would 429 everyone else too.

nginx's `ngx_http_realip_module` fixes this: it rewrites `$remote_addr`
from `X-Forwarded-For`, but only when the *connecting* peer's address is in
a trusted list, so a client that skips your reverse proxy and hits `web`
directly can't spoof its way into another client's bucket. The trusted
CIDRs are generated into `/etc/nginx/conf.d/00-real-ip.conf` at container
start (`web/docker-entrypoint.d/10-real-ip.sh`) from the `WEB_TRUSTED_PROXY_CIDRS`
env var (see `.env.example`), and default to the private ranges docker
networks and loopback reverse proxies use:
`10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 127.0.0.1/32 ::1/128`.

The default is enough for the Caddyfile above, where Caddy joins the same
`xenonsync` docker network as `web` (or reaches it over `localhost`). Only
set `WEB_TRUSTED_PROXY_CIDRS` yourself if your reverse proxy connects to
`web` from outside those ranges, e.g. over a public address or a
differently-addressed private network.

**Caveat: the default list is broad, and can let clients spoof their IP.**
The default CIDRs cover every private range. nginx trusts
`X-Forwarded-For` from any peer inside them, so if some clients can reach
`web` *directly* and appear to it as a private address, they can send their own
`X-Forwarded-For` and pick the per-IP rate-limit key they are counted under.
That happens when:

- `web`'s port is published to the network (`WEB_PORT`) and Docker's userland
  proxy is in use, or you run rootless Docker, or you use IPv6 NAT: in these
  setups the connection reaches `web` from the Docker bridge's gateway
  address, a private address, instead of the client's own;
- other, less trusted containers or LAN hosts can open connections to `web`.

Per-account limits still apply, so this weakens per-IP throttling rather than
bypassing authentication. To close it, list only the addresses your proxy really
connects from, for example when the proxy is a container with a fixed address
or on a dedicated network:

```bash
WEB_TRUSTED_PROXY_CIDRS="172.20.0.5/32"      # your proxy's address only
```

and prefer not publishing `WEB_PORT` to the network at all: bind it to loopback
(`ports: ["127.0.0.1:${WEB_PORT:-5173}:80"]` in your compose file) or reach
`web` only over the Docker network, so every request has to come through the
proxy.

## Required environment variables

See `.env.example` for the full list. The two that must never use the
sample defaults in any real deployment:

- `POSTGRES_PASSWORD` — database credential. Generate it with
  `openssl rand -hex 32`: the Compose files embed it in a connection URL, where
  characters such as `/` or `@` (which base64 output can contain) would break
  the URL.
- `JWT_SIGNING_KEY` — signs device access tokens and web session cookies;
  generate with `openssl rand -base64 48`. Rotating this invalidates all
  outstanding access tokens and signs every dashboard session out (refresh
  tokens are unaffected, since they're validated against
  `device_credentials.credential_hash` in the database, not signed).

`REQUIRE_ENCRYPTION` defaults to on (an unset variable means `true`) and must
stay on for any deployment holding real user data — see `docs/encryption.md`
§7. Only local testing or development should ever set it to `false` (or `0`);
any other non-empty value that is not `true`/`1` fails startup instead of
being guessed at, and the server logs a warning at startup when it is off.

### Apply settings without changing versions

Use this procedure for registration and backup settings. Keep the current
release, project name, credentials and volume mappings. Before applying
changes, check the effective environment for shell or stack overrides.

1. **Compose:** use the original directory, project, environment files,
   Compose files and overrides on every command. Preserve the running
   `XENON_SYNC_VERSION` for prebuilt images. Get the image references
   with `docker compose config --images` and the running container IDs
   with `docker compose ps -q`.

   **Portainer:** open the existing stack. Check its environment and
   resolved image references against the running containers on that
   Docker host. Ask the host operator to check image IDs if needed.
2. Before either update, verify every service that could be recreated,
   including `server`. On that host, compare the running container's
   image reference and ID with the configured reference and its local ID.
   Set `container_id` to the running container ID and `image_ref` to the
   resolved image name for that service.

   ```sh
   docker inspect --type container --format '{{.Config.Image}} {{.Image}}' "$container_id"
   docker image inspect --format '{{.Id}}' "$image_ref"
   ```

   A local rebuild can change the image behind the same tag. Stop if
   either lookup fails, the references differ, or the two image IDs do
   not match. Restore the intended image and recheck first.
3. **Compose:** apply the settings with
   `docker compose up -d --no-deps --no-build --pull never server` using
   the same options. **Portainer:** update the existing stack with image
   re-pulling off. A restart alone does not reload environment changes.
4. Wait for `server` to become healthy. Restart the existing `web` container
   in Portainer or use `docker compose restart web` with the same project
   options. This refreshes nginx's upstream address without replacing its
   image. Verify `GET /api/xenon/v1/version` through the client-facing
   origin before continuing.

### Closing registration

Registration is open by default. After creating your accounts, set
`ALLOW_REGISTRATION=false` in the effective server environment. For Compose
or Portainer, [apply settings without changing versions](#apply-settings-without-changing-versions).
For a standalone server, restart the service with the updated environment.

Confirm that `GET /api/xenon/v1/version` at the public origin returns
`"registrationEnabled": false`. If the request fails, check server health
and the proxy upstream. If the flag is true, correct the effective
configuration and reapply it. Repeat the check before exposing the service.
Closed registration rejects new accounts with HTTP 403 and
`registration_disabled`. Existing accounts, logins and devices keep working.

Each account is also capped at `MAX_ACCOUNT_STORAGE_BYTES` of stored sync data
(default 5 GiB, `5368709120`): its operation payloads plus its compacted
snapshot. Uploads past the cap are rejected. Lower
it if you share an instance and want a tighter bound per account.
A snapshot or compaction holds a whole account in memory, and all of them
together stay within `SNAPSHOT_MEMORY_BUDGET_MB` (default 1 GiB), so leave
the server that much memory beyond its other use. An account larger than
the budget, which the default cap allows, builds alone while others wait.

Other variables you may want to change are in `.env.example`, each with a
comment. `CORS_ALLOWED_ORIGINS` only matters if something calls the API from
a browser at a different origin than the dashboard.

## Configuration reference

Every setting the server reads, all from the environment (or a `.env` file in
its working directory). The Compose files pass through the ones marked
**C**; to set another one there, add it to the `server` service's
`environment:`. Durations are in seconds.

| Variable | Default | Meaning |
|----------|---------|---------|
| `DATABASE_URL` | required | PostgreSQL connection URL or [SQLite](#sqlite) absolute file URL. **C** (built from `POSTGRES_*`) |
| `JWT_SIGNING_KEY` | required | At least 32 characters, never a `.env.example` placeholder. **C** |
| `BIND_ADDR` | `127.0.0.1:8080` | `ip:port` to listen on. The Docker image sets `0.0.0.0:8080`. **C** |
| `BEHIND_PROXY` | `false` | Take the client address for rate limiting, sessions and approval prompts from `X-Forwarded-For` instead of the connection. `X-Real-IP` is never read. **C** (always `true`) |
| `TRUSTED_PROXY_HOPS` | `1` | With `BEHIND_PROXY`, how many proxies in front of the server append to `X-Forwarded-For`. The server reads the entry this many places from the right of the header, its lines read as one list: `1` is the address the proxy next to the server saw, `2` skips a CDN in front of it, provided that proxy keeps the CDN's `X-Forwarded-For` (Caddy does only for addresses in its `trusted_proxies`). Entries further left can be written by the client. A missing or unparseable entry falls back to the connection address |
| `CORS_ALLOWED_ORIGINS` | empty | Comma-separated origins allowed to call the API cross-origin. **C** |
| `DASHBOARD_DIR` | empty | A built dashboard (`web/dist`) the server serves beside the API, with the security headers of `web/security-headers.conf`. The [single-container image](installation.md#quick-start-one-container-with-sqlite) sets it; a directory without `index.html` stops startup. Empty: the API alone, as behind the `web` image |
| `REQUIRE_ENCRYPTION` | `true` | Reject unencrypted sync payloads. **C** |
| `ALLOW_REGISTRATION` | `true` | Accept new accounts. **C** |
| `MAX_ACCOUNT_STORAGE_BYTES` | `5368709120` | Stored sync data bytes per account, operations and snapshot. **C** |
| `SNAPSHOT_MEMORY_BUDGET_MB` | `1024` | Memory, in MiB, that snapshot and compaction builds share. Each build waits for room for its account's stored bytes plus 1 KiB per object first; an account larger than the budget builds alone |
| `MAX_DEVICES_PER_ACCOUNT` | `25` | Connected browsers per account. **C** |
| `FILE_STORAGE` | `database` | Where snapshot and restore point bytes are kept: `database`, `filesystem` or `s3`. See [File storage](#file-storage). Any other value, a missing setting of the chosen provider, or a setting of a provider not chosen stops startup. The server never falls back to another store |
| `FILE_STORAGE_PATH` | required for `filesystem` | Absolute path of the directory holding the files. Created with mode 0700 when missing. A directory other users can read stops startup |
| `FILE_STORAGE_S3_ENDPOINT` | AWS | Endpoint URL of an S3-compatible service. Plain `http://` only when written so |
| `FILE_STORAGE_S3_REGION` | required for `s3` | Signing region, for example `us-east-1`, or `auto` for Cloudflare R2 |
| `FILE_STORAGE_S3_BUCKET` | required for `s3` | Bucket name. The server never creates or configures it |
| `FILE_STORAGE_S3_PREFIX` | empty | Key prefix, so one bucket can hold other data. The server touches no key outside it |
| `FILE_STORAGE_S3_ACCESS_KEY_ID`, `FILE_STORAGE_S3_SECRET_ACCESS_KEY` | required for `s3` | Credentials for that prefix. They stay in the server's environment and never reach a client |
| `RESTORE_POINT_MAX_BYTES` | `33554432` | Max size of one bookmark restore point (32 MiB). The bundled nginx accepts uploads up to this default plus 64 KiB (`web/nginx.conf`), so a larger value also needs that location's `client_max_body_size` raised. **C** |
| `RESTORE_POINT_MAX_ACCOUNT_BYTES` | `1073741824` | Restore point bytes per account (1 GiB), separate from `MAX_ACCOUNT_STORAGE_BYTES`. **C** |
| `RESTORE_POINT_MAX_PER_ACCOUNT` | `50` | Restore points per account, pinned included. **C** |
| `RESTORE_POINT_MAX_PINNED` | `10` | Pinned restore points per account. **C** |
| `RESTORE_POINT_RETENTION_DAYS` | `90` | Unpinned restore points older than this are pruned; the newest is kept. **C** |
| `RESTORE_POINT_SCHEDULED_MIN_INTERVAL_SECS` | `72000` | Minimum gap between scheduled restore points of one account (20 h). **C** |
| `ACCESS_TOKEN_TTL_SECS` | `900` | Device access token lifetime. **C** |
| `REFRESH_TOKEN_TTL_SECS` | `2592000` | Device refresh token lifetime (30 days). **C** |
| `WEB_SESSION_TTL_SECS` | `1209600` | Dashboard session lifetime (14 days). **C** |
| `COMPACTION_INTERVAL_SECS` | `3600` | How often operation-log compaction runs. **C** |
| `TOMBSTONE_RETENTION_SECS` | `2592000` | Extra time a delete's raw log row is kept. **C** |
| `AUDIT_LOG_RETENTION_SECS` | `7776000` | How long audit-log rows are kept (90 days). **C** |
| `RUST_LOG` | `info` | Log filter (`tracing` env-filter syntax). **C** |
| `LOG_FORMAT` | `text` | `text` or `json`. **C** |
| `BACKUP_ENABLED` | `true` once a key is set | Write scheduled, encrypted database backups ([Backups](#backups)). Unset: on if `BACKUP_ENCRYPTION_KEY` is set and valid, otherwise off with a startup warning. `false` turns it off; `true` with a missing or invalid key stops startup. **C** |
| `BACKUP_ENCRYPTION_KEY` | none | Encrypts every backup; at least 32 characters, never a placeholder. Backups only run once it is set. **C** |
| `BACKUP_CRON` | `0 3 * * *` | When to back up: five-field cron expression, UTC. **C** |
| `BACKUP_DIR` | `/backups` | Where backup files go; must be writable when backups are on. **C** (fixed to the volume) |
| `BACKUP_KEEP_LAST` | `7` | Newest scheduled backups kept; older scheduled ones are deleted. Manual and pre-restore files are never deleted. **C** |
| `INACTIVE_DEVICE_COMPACTION_GRACE_PERIOD_SECS` | `2592000` | A device idle this long stops holding back compaction; it resyncs from a snapshot if it returns |
| `NEVER_SYNCED_DEVICE_COMPACTION_GRACE_PERIOD_SECS` | `86400` | The same for a device that never downloaded changes |
| `HOUSEKEEPING_INTERVAL_SECS` | `86400` | How often expired credentials, sessions and old audit rows are deleted |
| `DEVICE_CREDENTIAL_RETENTION_SECS` | `604800` | How long an expired refresh token row is kept |
| `EPHEMERAL_TOMBSTONE_RETENTION_SECS` | `2592000` | How long tab and window tombstones are kept |
| `DATABASE_MAX_CONNECTIONS` | `50` | PostgreSQL pool size, below `max_connections`. SQLite defaults to 1 and rejects any other value |
| `WEBSOCKET_PING_INTERVAL_SECS` | `30` | WebSocket keep-alive and re-authorization interval |
| `REQUEST_TIMEOUT_SECS` | `30` | Longest an HTTP request may run |
| `WEBSOCKET_SEND_TIMEOUT_SECS` | `10` | Longest one WebSocket send may block |
| `UPLOAD_SEMAPHORE_ACQUIRE_TIMEOUT_SECS` | `20` | Longest an upload waits behind the same device's previous one |
| `SHUTDOWN_DEADLINE_SECS` | `30` | Shared shutdown budget for requests, pool closure and background writers |

On/off settings accept `true`, `false`, `1` or `0`. A value that doesn't
parse, or is out of range (a zero interval, for example), stops the server at
startup with a message naming the variable. Rate limits are fixed in code
(`docs/security.md` §5).

## Content-Security-Policy and a separate API origin

The `web` image serves a strict Content-Security-Policy that only allows
same-origin resources and connections (see `docs/security.md` §4). That fits
the default setup, where the dashboard calls the API on its own origin through
nginx. If you build your own `web` image with `VITE_API_BASE_URL` pointing at a
different origin, add that origin to `connect-src` in
`web/security-headers.conf`, or the dashboard won't be able to reach its API.

## Building from source

`server/Dockerfile` builds with `SQLX_OFFLINE=true`, using the checked-in
`server/.sqlx/` query cache so that building the server container image does not
require connecting to a live Postgres instance during compilation. If you
change a query, regenerate the cache with `cargo sqlx prepare` (see
`CONTRIBUTING.md`).

## Running without Docker

The server is a single binary and the dashboard is a folder of static files, so
Docker is optional. The installation guide walks through building both
([option E](installation.md#e-without-docker)); this section covers keeping the
server running and what the proxy in front of it has to do.

**Server as a service.** Install the binary and keep its settings in a file only
root can read. The server's settings are the same environment variables as in
`.env.example`, plus `DATABASE_URL` and `BIND_ADDR` (see `server/.env.example`):

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin xenonsync
sudo install -d /opt/xenonsync /etc/xenonsync
sudo install -m 0755 server/target/release/xenon-sync-server /opt/xenonsync/
sudo install -m 0600 /dev/null /etc/xenonsync/server.env
sudoedit /etc/xenonsync/server.env     # DATABASE_URL=..., JWT_SIGNING_KEY=..., BIND_ADDR=127.0.0.1:8080, BEHIND_PROXY=true
```

An example systemd unit, `/etc/systemd/system/xenonsync.service`:

```ini
[Unit]
Description=Xenon Sync server
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=xenonsync
Group=xenonsync
WorkingDirectory=/opt/xenonsync
EnvironmentFile=/etc/xenonsync/server.env
ExecStart=/opt/xenonsync/xenon-sync-server
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

Enable it with `sudo systemctl enable --now xenonsync`. `GET /readyz` on
`BIND_ADDR` tells you whether it is up and can reach the database.

**What the proxy must do.** The dashboard and the API have to share one origin,
so one proxy in front of both:

- serve the dashboard's static files (`web/dist`) for every path, falling back to
  `index.html` for paths that are not a file (the dashboard is a single-page
  app);
- forward `/api/` to the server, including WebSocket upgrades on `/api/xenon/v1/ws`;
- terminate TLS and allow request bodies of at least the server's upload limit
  (about 126 MiB; the `web` image's nginx allows 150 MB);
- append the client address to `X-Forwarded-For`, or set it to that address
  alone. With `BEHIND_PROXY=true` the server keys per-client rate limits on the
  rightmost entry (`TRUSTED_PROXY_HOPS` from the right when several proxies
  append) and never reads `X-Real-IP`, so entries a client sends itself are
  ignored. Only set `BEHIND_PROXY=true` when the proxy is the sole way to reach
  the server, and bind the server to loopback so that holds.

The [installation guide](installation.md#e-without-docker) has a Caddy example that does all of this. The `web` image's
[`nginx.conf`](../web/nginx.conf) is a complete nginx equivalent: replace
`server:8080` with your server's address.

**Security headers.** The `web` image sets a strict Content-Security-Policy and
other headers from [`web/security-headers.conf`](../web/security-headers.conf)
(see [`security.md`](security.md) §4). Without the image you have to add them in
your own proxy, or the dashboard loses that protection.

## SQLite

Use SQLite for one Rust server with a private, writable directory on a
persistent local disk. The directory must support file locks and shared
memory. Mount the entire directory, including the WAL, shared memory
and lock files. Network shares, multiple replicas and ephemeral container
filesystems are unsupported. Existing Compose stacks keep PostgreSQL.
Changing the URL does not convert data. To copy an existing installation to
SQLite or back, see [Moving an installation](#moving-an-installation).

For a **new** installation, first [build the server](installation.md#e-without-docker).
Create the database directory with mode 0700, owned by the server account.
Save these settings alongside a persistent `JWT_SIGNING_KEY` in a private
`server/.env` file. Replace the PostgreSQL URL if you copied the sample.
Set the service working directory to `server/` and run all manual commands
there as the service account. Both then load the same `.env`. Remove
conflicting variables from the shell and service environment first because
exported values take precedence.

If the service manager supplies a separate environment file, a shell does
not inherit it. Run `init-sqlite`, `backup-now`, `restore-backup` and
`reconcile-sqlite` through the same service configuration, or explicitly
export the service settings into a private operator shell before invoking
the binary. Keep signing and backup keys out of shell history.

```dotenv
DATABASE_URL=sqlite:///var/lib/xenon/sync.db
FILE_STORAGE=database
DATABASE_MAX_CONNECTIONS=1
```

SQLite keeps snapshot and restore point bytes in the database with
`FILE_STORAGE=database`, or in a directory or bucket with `filesystem` or
`s3`, as [File storage](#file-storage) describes.

From `server/`, run the first command once and the second on every start.

```sh
./target/release/xenon-sync-server init-sqlite
./target/release/xenon-sync-server
```

Use an absolute path without URL options. Initialization refuses an existing file. Startup
checks the application ID, migration checksums, tables, integrity and
foreign keys, applies pending migrations and refuses an unavailable or
incompatible installation. A second instance fails to acquire the lock.
Leave the lock file in place even when the server has stopped.

One connection serializes requests and maintenance. Writes use WAL with
full synchronization. A writer waits up to two seconds for SQLite's lock,
and requests wait up to five seconds for the pool. A busy database can
therefore return errors during compaction or backup. Use PostgreSQL when
you need more concurrency. After a crash, keep the database and its WAL
together and start normally so SQLite recovers committed transactions.
If startup fails, preserve the original volume and check the mount, path,
permissions and available space before recovering to a fresh directory.

### SQLite backups and recovery

Set `BACKUP_ENCRYPTION_KEY` and a separate persistent `BACKUP_DIR` as
described below. Scheduled backups use SQLite's `VACUUM INTO` to capture
a consistent database including committed WAL changes, then compress and
encrypt it. Allow space beside the database for a private temporary image
and in the backup directory for the encrypted copy. Treat any leftover
`.xenon-*` scratch directories after a crash as sensitive database files.
Give each installation its own backup directory on a filesystem with
locking, atomic rename and directory sync. The server checks directory
sync before using the SQLite backup directory. On a platform that cannot
open and sync directories, use a compatible host for SQLite backup and
restore or leave scheduled backups disabled. Keep the stable lock file and
the separate `.xenonsync-sqlite-owner` marker in place. A different
installation cannot take over the directory, select a default backup there
or prune it. The writer removes failed output immediately. The next
backup clears interrupted SQLite partials
under that lock, leaving completed files and PostgreSQL backups alone.
Copy finished `xenonsync-sqlite-v1-*.sqlite.zst.age` files off the host.
Copying a running database file alone can lose committed writes.

Keep an independent, access-controlled record of account erasures,
device revocations, password replacements and recovery code rotations
by UUID outside the backup volume. Include grants that must be retired
after credential changes. The backup can only describe
the state at its cutoff. The operator must establish the record's origin
and completeness through the recovery point.

1. Stop the instance before running `backup-now`, `delete-account` or
   `restore-backup`. Isolate the recovery host from traffic.
   `list-backups` lists only the configured database format.
2. Use the release that wrote the backup and its encryption key. For an
   existing installation run `./target/release/xenon-sync-server restore-backup`
   for the latest scheduled or manual copy, or name a file. On a replacement
   volume initialize a new database, set a fresh empty `BACKUP_DIR` and pass
   the original backup's absolute path explicitly.
3. The command verifies the decrypted image, checks the schema and asks
   before replacing data. It syncs a safety copy first when rows are present.
   Restore clears browser sessions and pending approvals. The database
   remains blocked from serving traffic, including after a crash.
4. Prepare a private JSON file from the independent record covering all
   changes since the selected backup. All four fields are required arrays
   of UUID strings. `erasedAccounts` lists erased account IDs and
   `revokedDevices` lists revoked device IDs. `retiredPasswords` lists
   accounts whose password changed. `retiredRecoveryCodes` lists accounts
   whose code was used or replaced. Include an account in both lists if
   both changed. Never put secrets in the file. Use an empty array only
   when independent evidence establishes no entries apply.

   If the record is missing or uncertain, **keep the installation offline**.
   The command validates the format but cannot check the record's provenance.
5. Run `./target/release/xenon-sync-server reconcile-sqlite /secure/recovery.json`.
   It applies erasures and revocations and disables the listed credentials
   without deleting retained accounts. It checks saved cursor ceilings and
   clears the startup block only on success. A disabled password requires
   recovery with an unaffected recovery code or approval from two trusted
   devices. If neither is available, retain the isolated database and
   recover from a more recent verified copy. After an interruption, repeat
   with the same complete record. Verify the result in isolation before
   admitting traffic. Retain the old volume until verified. For rollback,
   keep the original directory intact or restore the named safety copy
   and repeat reconciliation.
6. Update surviving extensions before reconnecting. Each restored account
   has a new cursor generation. A client must apply a snapshot and send
   that generation before it can resume incremental downloads.

The PostgreSQL dump and recovery commands below apply only to PostgreSQL.

## File storage

`FILE_STORAGE` decides where the server keeps the bytes of snapshots and
restore points. They are ciphertext the server cannot read. The choice
changes neither the database nor anything a client sees: the API, its
responses and the dashboard are the same with every provider, on PostgreSQL
and on SQLite.

- `database` (default) keeps the bytes in their database rows. One database
  backup holds everything.
- `filesystem` keeps one file per stored item in `FILE_STORAGE_PATH`.
- `s3` keeps one object per stored item in an S3-compatible bucket.

Changing the provider applies to new files. Bytes already kept in the
database stay readable under every provider. Files in a directory or bucket
are read only from the store configured now, so switching away from one,
or between two, makes its files answer `500`. To move the files you have,
see [Moving an installation](#moving-an-installation).

At startup the server writes, reads back and deletes one small file in the
store. If that fails, for example because of a missing directory permission,
a wrong key or an unreachable endpoint, the server does not start and says
why.

### Local directory

```dotenv
FILE_STORAGE=filesystem
FILE_STORAGE_PATH=/var/lib/xenon/files
```

Put the directory on persistent storage the server account owns (uid 10001
in the Docker image): a host directory or a named Docker volume, never the
container's own filesystem.
The server creates it with mode 0700 when missing and refuses one that other
users can read. Each file is named by an internal ID and never changes. A
file whose name ends in `#` and a number is an unfinished write left by a
crash. Delete such files only while the server is stopped.

### S3-compatible bucket

```dotenv
FILE_STORAGE=s3
FILE_STORAGE_S3_ENDPOINT=https://s3.example.com
FILE_STORAGE_S3_REGION=us-east-1
FILE_STORAGE_S3_BUCKET=xenon-sync
FILE_STORAGE_S3_PREFIX=files
FILE_STORAGE_S3_ACCESS_KEY_ID=...
FILE_STORAGE_S3_SECRET_ACCESS_KEY=...
```

Create the bucket yourself and keep it private. The server sets no ACL,
signs no public link and gives no client a key, URL or credential. Grant
the key `GetObject`, `PutObject` and `DeleteObject` on the prefix and
nothing else. Each item is the object `<prefix>/<id>`, written once.

The server needs path-style requests (`https://endpoint/bucket/key`), SigV4
signing, and conditional writes (`If-None-Match: *` on `PutObject`), which
stop a retried write from replacing a file. These are the settings for
common services. They are not certified, so run a test installation against
yours first:

| Service | Endpoint | Region |
| --- | --- | --- |
| Amazon S3 | leave unset | the bucket's region |
| MinIO | `https://minio.example.com:9000` | `us-east-1` unless you changed it |
| Cloudflare R2 | `https://<account id>.r2.cloudflarestorage.com` | `auto` |

A service that ignores `If-None-Match` still works, but loses the guarantee
that a retry cannot replace a file. Leave bucket lifecycle and expiry rules
off for the prefix. The server decides when a file can go: a rule that
deletes or archives objects can remove a file the database still uses, and
reading it then answers `500`. Object versioning is harmless, but its old
versions are yours to expire.

### Retention

The server removes a file only through housekeeping, at least an hour after
its last reference left the database or its upload was abandoned. The file
store therefore holds every referenced file, plus deleted and abandoned ones
for up to an hour and one housekeeping interval. A removal that fails is
retried on the next pass. Restore point limits and retention
(`RESTORE_POINT_*`) apply the same way with every provider.

## Backups

The server can write a scheduled, encrypted dump of the whole database into
its data folder. It is **on by default, but only once you set
`BACKUP_ENCRYPTION_KEY`**: without a key, or with one that is too short or
still a placeholder, the server starts normally, writes no backups and logs a
warning. The server talks to no storage provider, so copying the files off the host (Backrest/restic, rclone, a cron
`rsync`, ...) is your job. On its own the folder sits on the same host as the
database and is not disaster recovery.

### Before an upgrade

Back up the running version before changing settings or images. The built-in
backup needs a valid `BACKUP_ENCRYPTION_KEY`, a writable persistent
`/backups` mount that supports directory sync on Unix and a server that supports `backup-now`. If any is missing
or the backup fails, use a [host database backup](#host-database-backup).
Do not recreate services to enable backups before securing a current copy.

A backup restores only on a server whose newest migration is the one the
backup names, and only into a database with that same migration history or
none. After an upgrade that adds a migration, restore an older backup this
way:

1. Create a new, empty PostgreSQL database. Leave the migrated one as it is
   until the restore has succeeded.
2. Point `DATABASE_URL` at the new database and run `restore-backup` with the
   release that wrote the backup.
3. Start that release against it and check the data.
4. Upgrade again. The newer release migrates the restored database at
   startup.

### Host database backup

Have the operator take a consistent [PostgreSQL dump](#plain-pg_dump)
of the running database, or stop writes and shut down PostgreSQL cleanly
before snapshotting its data volume. Preserve settings and credentials
separately. Protect the backup, copy it off the host and verify it by
restoring into an isolated database. Defer the upgrade if verification fails.

### Portainer backup

Use the current stack without a host checkout or `.env` file. Check the
[backup prerequisites](#before-an-upgrade) first. If there is no configured
key, use the [host database backup](#host-database-backup) before making any
changes. To enable future backups, follow [Turning it on](#turning-it-on).

1. In **Stacks**, open the running stack's **server** container, select
   **Console**, choose `/bin/sh` and connect as the service user.
2. Run the backup and confirm the new manual file appears with a nonzero size.

   ```sh
   /app/xenon-sync-server backup-now &&
     /app/xenon-sync-server list-backups
   ```

3. Copy the completed file off the host through your volume backup process.
   Keep the key separately. If the commands or copy fail, use the
   [host database backup](#host-database-backup) before proceeding.

### Turning it on

Keep your existing `BACKUP_ENCRYPTION_KEY`. If you have no key, generate
one on a trusted machine with `openssl rand -base64 48`, save it separately
and set it in the Compose or Portainer stack environment. Both Compose
files mount the `xenon-backup` volume at `/backups`.

To enable scheduled backups, remove any `BACKUP_ENABLED=false` override
(including `0`) or set `BACKUP_ENABLED=true` in the effective server
environment. Adding a key alone leaves an explicitly disabled schedule off.
With the flag unset, a usable key enables scheduling. With `true`, a missing,
short or placeholder key prevents startup.

Keep your existing schedule and retention settings unless you want to
change them. The defaults are:

```bash
BACKUP_CRON="0 3 * * *"     # five fields, UTC
BACKUP_KEEP_LAST=7
```

For Compose and Portainer, [apply settings without changing versions](#apply-settings-without-changing-versions),
including the image ID check before the update and the web restart after
the server is healthy. Open [Backups](#seeing-them-in-the-dashboard) and
confirm scheduling is enabled with the expected schedule and next run.
If it is off or the next run is missing, check the effective settings and
server logs before relying on it. A successful `backup-now` verifies a
manual backup only. It can succeed while scheduling is disabled.

With backups on, the server refuses to start if `BACKUP_CRON` does not parse
or if `/backups` is not writable. If the server was down at a scheduled time it
takes one backup at startup; a failed run is retried after an hour. A bind
mount instead of the named volume must be owned by uid 10001.

**Keep a copy of `BACKUP_ENCRYPTION_KEY` outside the server** (a password
manager). Without it every backup is unreadable. The key also sits in the
server's environment next to the files, so the encryption protects the copies
that leave the host, not a compromised host.

### What gets written

```
/backups/xenonsync-backup-v2-20261113T030000Z.sql.zst.age            scheduled
/backups/xenonsync-backup-v2-20261113T030000Z-manual.sql.zst.age     backup-now
/backups/xenonsync-backup-v2-20261113T030000Z-prerestore.sql.zst.age before a restore
```

The `v2` marker identifies the backup format. The database schema is version 1.
Startup catch-up, automatic restore selection and retention only consider
files in the current format. Keep pre-release copies separate. Renaming
an old file cannot make it compatible.

Each file is one consistent snapshot of every table (taken while sync keeps
running), compressed with zstd and encrypted with
[age](https://age-encryption.org) using `BACKUP_ENCRYPTION_KEY` as the
passphrase. It includes the `users` rows that hold each account's wrapped key:
the encrypted sync data cannot be read without them. A file is written as
`<name>.partial` and renamed when complete, so **ignore `*.partial` files when
copying the folder**; leftovers from a crashed run are removed at the next
run. After each successful backup the server deletes the oldest scheduled
files beyond `BACKUP_KEEP_LAST`. Manual (`backup-now`) and pre-restore files
are never deleted automatically and do not count toward the limit: remove them
yourself when you no longer need them. Files whose names do not match the
patterns above are never touched. Disk use is about `BACKUP_KEEP_LAST` + 1
times the compressed database size, plus any manual and pre-restore files. Encrypted files
do not deduplicate in tools like restic: each daily file is stored in full.

The outcome of each run is logged and recorded in the audit log
(`backup_completed`, `backup_failed`, `backup_restored`).

Resource use: the database streams straight to disk, so memory stays flat
however large it is; the only peak is about 128 MiB for a moment at the start
of each backup and restore, while the passphrase is turned into an encryption
key.

### Seeing them in the dashboard

The dashboard has a read-only **Backups** page: whether backups are on, the
schedule and next run, the files in the folder, and the history of recent runs
(completed, failed, restored). Xenon Sync has no admin role, so **every account
on the server sees it**; it shows file names, sizes, times and row counts,
never file contents or keys, and it can't start, change or restore anything.
Failures show only that a run failed; the reason is in the server log. History
comes from the audit log, so it goes back as far as `AUDIT_LOG_RETENTION_SECS`
(90 days by default).

### Commands

For Compose, [check the key and volume](#before-an-upgrade) first. Without
a valid `BACKUP_ENCRYPTION_KEY`, use the [host database backup](#host-database-backup).
Keep the running project's Compose options, including `-f docker-compose.prod.yml`
for prebuilt images. Run these commands in the current server container.

```sh
docker compose exec -T server /app/xenon-sync-server backup-now &&
  docker compose exec -T server /app/xenon-sync-server list-backups
```

Verify the new manual backup and copy it off the host. For recovery, follow
[Restoring](#restoring) with the server stopped.

The Xenon account dashboard and API cannot run server-wide backup or restore
commands. They require operator access to the service. Portainer operators can
[create a backup in the container console](#portainer-backup).

### Restoring

1. **Stop the server**: `docker compose stop server`. The command refuses to
   run while another connection of the same database user is open, which is
   what the running server is.
2. `docker compose run --rm server restore-backup [<file>]`.
3. The server checks decryption, compression integrity, row counts and
   the backup format. The backup must name this server's schema version
   and SQLx migration checksum. An existing database must have matching
   migration history. A mismatch stops the restore before confirmation.
4. If the database holds data, you see what will be replaced and must type
   `restore`. A safety backup of the current data
   (`...-prerestore.sql.zst.age`) is written first; if that fails, nothing is
   changed. It is skipped when the database is empty (a fresh install).
5. The server initializes the schema on an empty database. It loads
   the data in one transaction and rolls back the rows on failure.
   Restore never drops existing tables to accommodate another schema.
6. `docker compose up -d server`. Devices resync on their own (a device that
   was ahead of the restored data gets `cursor_invalid` and falls back to a
   snapshot, `docs/protocol.md` §10.1); sessions and passwords are those of
   the backup.

Restoring on a brand-new server works the same way: start it once so the
database exists, stop `server`, copy the files into the volume, and run the
command.

### Reading a backup without Xenon Sync

A file is a plain `psql` script under the encryption and compression, so you
are not locked in. Into a database that already has the schema (start the
server once, then stop it):

```bash
age -d xenonsync-backup-v2-20261113T030000Z.sql.zst.age | zstd -dc | psql -U xenonsync xenonsync
```

`age` asks for `BACKUP_ENCRYPTION_KEY` as the passphrase.

### Plain `pg_dump`

A PostgreSQL dump needs no Xenon backup key. From the host, use the
running project's Compose options and a new output filename. The dump
contains private data. Protect it and verify the command succeeded before
using it. This example uses the database settings inside the container.
If the dump fails, defer the upgrade. Leave any pre-existing backup intact.

```sh
(umask 077 && set -C && docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > backup.sql)
```

Test the dump with `psql -X -v ON_ERROR_STOP=1` against an empty, isolated
database with the required roles. Verify the restored data before proceeding.

### Backups when files are kept outside the database

With `FILE_STORAGE=database` one backup holds everything, and this section
does not apply. A separate file store holds bytes the database only
references, so a backup is two copies that must agree. Every file the
database copy references must be in the file copy, complete and unchanged.

The server gives you three guarantees to build on. A file never changes and
its ID is never reused. A reference is committed only after its file is
complete. Bytes are removed only by housekeeping, and only once the
reference has been gone from the database for an hour.

1. Take the database backup first. It is one consistent cut.
2. Copy the file store after the database backup has finished. Files added
   since the cut are extra and harmless.
3. Keep housekeeping from running between the two, or it can remove a file
   the database copy still references. It runs when the server starts and
   every `HOUSEKEEPING_INTERVAL_SECS` after that. Stop the server for the
   copy, or take both copies between two passes.

For a local directory, copy it with a tool that keeps the files whole,
for example `rsync -a /var/lib/xenon/files/ /backup/files/`, or archive a
stopped installation's volume. For a bucket, copy the prefix, for example
`rclone copy remote:xenon-sync/files /backup/files` or
`aws s3 sync s3://xenon-sync/files /backup/files`. Copy into an empty or
matching destination: an old copy merged with a new one is complete, but
keeps files the new database no longer needs.

To restore, put the files back first, then the database, then start the
server. On SQLite, `backup-now` and scheduled backups are the database
copy, and `reconcile-sqlite` runs after `restore-backup` and before the
start. An account it erases has its files queued for removal like any
other erasure. Restore the complete set into the same path or prefix, or point
`FILE_STORAGE_PATH` or `FILE_STORAGE_S3_PREFIX` at where you restored it.
A file directory you restore must again be mode 0700. A restored reference whose file is missing or altered is never
served: reading that restore point or snapshot answers `500` until you
restore the file. Removals that were pending at the cut are in the
database copy (`unreferenced_files`) and run again. Removing a file that is
already gone succeeds. A file in the store that no row of `sync_snapshots`,
`bookmark_restore_points` or `unreferenced_files` names is unreachable by
any client and takes space until you delete it.

`restore-backup` writes its safety backup of the data it replaces from the
database only. Copy the file store yourself before you restore over a live
installation, or the replaced state cannot be brought back.

The file copy is ciphertext, like the database's payload columns. Protect it
the same way, and never hand a client a path, a public link or a credential
for the store.

### About encrypted data and account removal

With `FILE_STORAGE=database`, restore points (`bookmark_restore_points`) are
rows in the same database, so backups include them, and they can be up to
`RESTORE_POINT_MAX_ACCOUNT_BYTES` per account. If a reverse proxy sits in front of the server, let it accept
bodies up to `RESTORE_POINT_MAX_BYTES` plus 64 KiB of JSON overhead.

If E2E encryption (`docs/encryption.md`) is enabled, `sync_operations.payload`
and `sync_snapshots.data` contain only opaque encrypted blobs — a database
backup alone is sufficient for disaster recovery of the encrypted data. The
backup holds each account's key only in wrapped form, encrypted under a key
derived from the account password, and in a second copy under a key derived
from the user's recovery code; the server never sees either. A restored
database is therefore only readable by someone who knows the password or the
recovery code: if a user loses both, their data is unrecoverable by design
(docs/encryption.md §9) — this is not a backup gap, it's the point of E2E
encryption. Keep backups as private as the database itself, since they also
hold the account metadata (emails, device names) in the clear.

Deleting an account removes its data from the live database immediately.
Files it had in a separate store become unreadable in the same transaction
and their bytes go with the first housekeeping pass an hour or more later. Neither reaches backups
taken before; scheduled ones age out with `BACKUP_KEEP_LAST`,
manual and pre-restore files stay until you delete them, and your own
retention applies to the copies you keep elsewhere.

## Moving an installation

`migrate` copies a whole self-hosted installation to another database, file
store, or both, while the server is stopped:

- PostgreSQL to SQLite, and SQLite to PostgreSQL
- files between the database, a local directory and an S3-compatible bucket,
  in any direction
- both at once, for example SQLite to PostgreSQL with files in a bucket

Only these commands start a move. Editing `DATABASE_URL` or `FILE_STORAGE`
never copies anything. A move stays between your own databases and stores:
it never sends a library to the managed account service, and it is not an
export of one account or a way to recover an account. Every account,
device, credential, cursor, delete, ruleset, restore point and quota total
moves together, as ciphertext; the command never needs a key that opens it.

### Steps

1. Take a [manual backup](#commands) and, with a separate file store,
   [copy the files](#backups-when-files-are-kept-outside-the-database).
   The move does not need them; a rollback past a cutover does.
2. Write the destination's settings into a private file, for example
   `destination.env`, in the same form as `.env`. Only `DATABASE_URL` and the
   `FILE_STORAGE` settings are read from it:

   ```dotenv
   DATABASE_URL=postgres://xenon:...@db.example.com/xenonsync
   FILE_STORAGE=s3
   FILE_STORAGE_S3_ENDPOINT=https://s3.example.com
   FILE_STORAGE_S3_REGION=us-east-1
   FILE_STORAGE_S3_BUCKET=xenon-sync
   FILE_STORAGE_S3_PREFIX=files
   FILE_STORAGE_S3_ACCESS_KEY_ID=...
   FILE_STORAGE_S3_SECRET_ACCESS_KEY=...
   ```

   A PostgreSQL destination is an empty database the server role owns. A
   SQLite destination is a file that does not exist yet, in a directory set
   up as in [SQLite](#sqlite). A directory or bucket prefix must be empty.
   Paths are the ones the server container sees, so a new SQLite file or
   file directory goes on a mounted volume.
3. Stop the server: `docker compose stop server`.
4. Check the move. Nothing is copied:

   ```sh
   docker compose run --rm -v ./destination.env:/run/destination.env:ro \
     server migrate check /run/destination.env
   ```

   The command uses the server's own settings as the source. It shows what
   it would copy and stops with the reason when the move is unsafe: the
   source is still in use, either database has a schema version other than
   this server's or tables it does not copy, the source and destination are
   the same, the destination database holds data, the destination store
   holds files that are not this installation's or is the source's own
   store, a source file is missing, or a local destination has too little
   free space. Free space is
   measured for a SQLite file and a local directory, with a tenth to spare.
   It is not measured for a PostgreSQL server or a bucket, where running out
   fails the copy instead.
5. Copy: the same command with `copy`. The source is read in one consistent
   snapshot; in PostgreSQL every table is locked against writes while it
   runs. The destination gets its schema if it has none, then every row in
   one transaction. Files go into a separate store first, each under its
   existing ID or one derived from its row. The transaction commits only
   after every row and file read back from the destination matches the
   source, every file checked against its recorded length and digest. If
   something connected to the source during the copy, nothing is committed.
6. Verify, also again later if the servers were touched: the same command
   with `verify`. It compares the destination with the source without
   writing.
7. Cut over: replace `DATABASE_URL` and the `FILE_STORAGE` settings in the
   server's `.env` with the destination's, keep every other setting,
   `JWT_SIGNING_KEY` above all, and start the server. Devices and dashboard
   sessions stay signed in and continue from their cursors: nothing is
   downloaded twice, deletes stay deleted and revoked devices stay revoked.

To roll back, stop the server and start it with the old settings. The source
was never written. Changes made on the destination after the cutover are not
in it.

### When a copy stops

A failed or interrupted copy commits no rows, and the source is unchanged.
Fix what it reported and run `copy` again. A destination it created keeps
its empty schema, which the next run accepts. Files it already placed in a
separate store stay there, and the next run reuses each one whose bytes
match. A file whose bytes differ stops the copy instead of replacing it. To
give up, delete the destination database or SQLite file and the directory
or prefix.

`verify` reports which tables differ. A difference means the destination
was changed or the source was used after the copy. Delete the destination
and copy again, as above.

### What carries over

- **Versions**: both databases must be at this server's schema. Upgrade the
  source by starting the new server version on it once, and stop it before
  moving. A SQLite restore awaiting `reconcile-sqlite` cannot be moved.
  Accounts restored from a SQLite backup keep their cursor generation, which
  makes devices holding pre-restore cursors take a snapshot. PostgreSQL has
  no cursor generation, so an installation with restored accounts moves
  only to another SQLite database.
- **Backups**: each database lists and restores only its own format. Keep
  the source's backups for a rollback, and take a new backup on the
  destination after the cutover. A SQLite destination needs a `BACKUP_DIR`
  holding no other SQLite installation's backups.
- **Revocations and deletions**: revoked devices and credentials, expired
  sessions, tombstones and deleted accounts move as they are.
- **Incomplete uploads**: a file upload that was not published before the
  server stopped is not moved; the client sends it again. A published file
  that is missing or altered stops the copy.
- **Snapshots**: SQLite keeps large snapshots in parts, PostgreSQL in one
  piece. A move joins or keeps them, up to the 256 MiB snapshot read limit.
  Timestamps keep microseconds.
- **Retention**: restore point pins, limits and quotas carry over.
  Housekeeping, compaction and scheduled backups start on the destination
  with its server. Files the source's housekeeping had queued for deletion
  stay with the source.

## Database migrations

Start with an empty PostgreSQL 16 database owned by the server role.
Startup applies the embedded [Xenon Sync baseline](../server/migrations/0001_init.sql)
and records version 1 and its checksum in `_sqlx_migrations`. Subsequent
starts validate that history and apply only new migrations. Published
migrations are append-only.

[Version 2](../server/migrations/0002_file_storage.sql) adds file references
for snapshots and restore points. It adds columns and one table and rewrites
no existing row, so an upgrade does not copy a library. Bytes written under
version 1 stay inline and read back unchanged.

SQLite's [version 3](../server/sqlite-migrations/0003_file_storage.sql)
makes the same change. SQLite cannot relax a constraint in place, so the
upgrade rebuilds `sync_snapshots` and `bookmark_restore_points` and copies
each row once, bytes and digests unchanged. Leave room for a second copy of
those tables on the database volume for the first start of this release. A
SQLite backup taken before the upgrade restores only with the release that
wrote it.

For pre-release development fixtures, create a new database explicitly
and regenerate the fixtures. The server cannot import those databases or
backups and never resets them automatically. Preserve any data you need
separately. Never change the recorded checksums.

For manual setup with the matching SQLx CLI, run these commands from the
repository root using the same server role and database as startup.

```bash
cd server
sqlx migrate run --database-url "$DATABASE_URL"
sqlx migrate info --database-url "$DATABASE_URL"
```

## Disaster recovery checklist

1. Have `BACKUP_ENCRYPTION_KEY` from your own records (the server's `.env` is
   gone with the host) and the newest backup file from wherever you copy them
   to.
2. Deploy the stack again, start it once, then `docker compose stop server`.
3. Put the backup file into the `xenon-backup` volume and run
   `docker compose run --rm server restore-backup <file>` (see
   [Restoring](#restoring)). Restoring from a `pg_dump` file instead: load it
   with `psql` into the `postgres` service.
4. `docker compose up -d server`. Migrations are idempotent
   (`sqlx::migrate!` tracks applied versions) and safe to re-run.
5. Devices resume incremental sync from their last acknowledged cursor, or
   fall back to snapshot resync automatically if that cursor is no longer
   covered by the restored data (`docs/protocol.md` §10.1, §11).
6. If encryption is enabled, sign in to the dashboard (or reconnect a device)
   with a restored account's password to confirm the restore is complete —
   the database alone cannot decrypt anything.
7. Once a year, practise steps 2–4 on a spare machine: a backup nobody has
   restored is a hope.

## Health checks

`GET /healthz` returns `200 ok` once the process is up. It checks nothing
else — it's pure liveness, so it never reports unhealthy for a reason a
process restart can't fix.

`GET /readyz` additionally runs `SELECT 1` against the connection pool with
a 2s timeout. It answers `200 {"status":"ok"}`, or `503` with
`{"status":"error"}` or `{"status":"timeout"}` if the database is unreachable
or the query times out. The body carries nothing else, since the endpoint
needs no sign-in; the pool's size and idle counts are logged at `debug` level
on each check (see [Logs](#logs)). The `503` lets an orchestrator detect
(and restart or stop routing to) an instance whose
pool can no longer reach Postgres, rather than that going unnoticed while
every real endpoint 500s. The Dockerfile's `HEALTHCHECK` (and Docker
Compose's container health status) uses this endpoint.

## Logs

The server logs to standard output: `docker compose logs server`, or the
journal for the systemd unit above. `RUST_LOG` selects what is logged (default
`info`; for example `RUST_LOG=info,xenon_sync_server=debug`), and
`LOG_FORMAT=json` switches from text lines to one JSON object per line for a
log collector. The Compose files rotate each container's log at 10 MB, keeping
three files.

Logs never contain passwords, `authKey`s, tokens, key material or synced data
(`docs/security.md` §7). Security events such as logins, revocations and
account deletion are recorded in the `audit_logs` table, kept for
`AUDIT_LOG_RETENTION_SECS` (default 90 days).

## Deleting an account (operators)

Users delete their own account from the dashboard (**Security → Danger zone**)
or through the API, which removes everything under it and takes effect
immediately:

```http
DELETE /api/xenon/v1/auth/account
Cookie: xenonsync_session=...; xenonsync_csrf=...
X-CSRF-Token: <the xenonsync_csrf value>
Content-Type: application/json

{ "authKey": "<the account's current authKey>" }
```

The `authKey` is derived from the account password by the client
(`docs/encryption.md` §2), so only the account holder can produce it; the
response is `204`, and a wrong key is `401` with nothing deleted. See
`docs/protocol.md` for the details.

If an account has to be removed without its holder (a departed user, abuse),
delete its row; every other table cascades from it:

```bash
docker compose exec postgres psql -U xenonsync xenonsync \
  -c "DELETE FROM users WHERE email = 'user@example.com';"
```

Then restart `server` (`docker compose restart server`). The database is the
source of truth, but the running server caches session and device validity for
up to 30 seconds and may hold an open WebSocket, so without a restart that
user's already-signed-in browser and connected extensions keep working until
those expire. Audit-log rows for the account stay, with the account columns
nulled. Deleting by hand skips the `account_deleted` audit event the API
writes.

## Deleting an account for a user who lost their password

A user who forgot their password resets it themselves with their recovery
code (**Forgot your password?** on the sign-in page). If they lost the code
too, their data on the server can't be decrypted by anyone, and the account
blocks their email from registering again. Delete it from the server host:

```bash
docker compose exec server /app/xenon-sync-server delete-account user@example.com
```

(Option E: run `xenon-sync-server delete-account user@example.com` with the
server's environment.) The command asks you to type `delete`, removes the
account and everything under it exactly like the dashboard's account
deletion, and records `account_deleted_by_operator` in the audit log. The
server sends no email, so make sure the request really comes from the
account's owner first. The account's sessions and devices stop working within
30 seconds. The user can then register again; their browsers upload their
bookmarks and history again when reconnected.
