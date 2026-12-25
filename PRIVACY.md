# Xenon Sync Privacy Policy

_Last updated: 2026-12-24_

Xenon Sync runs in two ways, and this policy covers both:

- **Self-hosted:** a Xenon Sync server you run yourself, or that someone you
  trust runs. Its operator holds your data. The Xenon Sync developers receive
  nothing from it.
- **Managed Xenon Account:** the account service the Xenon project runs at
  `account.xenonbrowser.com` on [the providers below](#providers-of-the-managed-service).
  It is not open for public registration yet. Provider retention periods
  marked _to be confirmed_ are checked in a live review before it opens, and
  this policy will name them then.

Either way your bookmarks, history and tabs are encrypted on your devices
before they leave them. Whoever runs the service stores ciphertext it cannot
read, plus the metadata each section below lists.

## What the extension accesses, and why

| Permission            | Purpose                                                             |
|------------------------|----------------------------------------------------------------------|
| `bookmarks`            | Read and write bookmarks so they can be synced.                      |
| `history`              | Read and write browsing history so it can be synced, only with a self-hosted server and only while it is on in Settings. |
| `tabs`                 | Read open tabs/windows to optionally sync them, never private windows.|
| `tabGroups` (optional) | Read/apply tab group title, color, and collapsed state, if supported.|
| `storage`, `unlimitedStorage` | Store your settings and a local sync cache/queue on-device.  |
| `alarms`               | Schedule periodic background sync checks.                            |
| `contextMenus`         | Add the "Send to device" right-click menu.                           |
| `favicon` (not in Firefox) | Show the site icons this browser already has beside your bookmarks in the Xenon Account portal. Nothing is downloaded for it. |
| `notifications` (optional) | Show a notification when a tab is sent or arrives, only if you turn it on. |
| Host permission (optional, requested per-site) | For the exact server address you enter when connecting a device, requested once and for that origin only. |
| Host permission for all sites (optional) | Only while you check your bookmarks for dead links from the Xenon Account portal, after you agree in the extension's own window. It is given back when the check ends. |

## Where your data goes

The extension only ever communicates with the service **you** select: the
address of a self-hosted server you enter, or the managed Xenon Account
service. It contacts neither before you connect it nor after you disconnect,
never sends data to the developers or to any other third party,
and it contains no analytics.

One feature contacts other sites, and only when you start it: checking your
bookmarks for dead links. The extension then asks the site of each bookmark
whether the page still exists, without cookies or a referrer. Those sites see
your IP address, as on any visit. The service is not told the addresses or the
answers.

With encryption enabled (the default for any real deployment, see
[`docs/encryption.md`](docs/encryption.md)), your bookmarks, history, and tab
data are encrypted on your device before being sent, and the service only
ever stores ciphertext it cannot read.

## What a self-hosted server stores

A self-hosted server stores the following in its PostgreSQL or SQLite
database, and the encrypted snapshot and restore point bytes in the same
database, a directory or an S3-compatible bucket its operator chose
([file storage](docs/deployment.md#file-storage)):

- **Account:** your email address, a hash of a sign-in key derived from your
  password (never the password itself), the key-derivation salt and
  parameters, and your account key in encrypted form. The server cannot decrypt
  it.
- **Devices:** the name you give each browser, its browser name and version,
  platform and extension version, and when it was last seen.
- **Dashboard sessions:** a hash of the session identifier, its expiry, and the
  IP address and user agent of the browser that signed in.
- **Synced data:** encrypted bookmark, history and tab payloads. Stored beside
  them, unencrypted, so the server can order and store them: the type and random
  identifier of each object, the kind of change, timestamps and sizes, and the
  number of history visits per hour (counts only, never URLs or titles).
- **Restore points:** encrypted copies of your bookmark tree that your browsers
  save so you can roll back (daily, before a restore, and in a few other
  situations; you can also make them yourself). The server cannot read them. It
  stores beside each one, unencrypted, when it was made, by which device, what
  kind it is, its size, the number of bookmarks and whether you pinned it.
  Unpinned ones are deleted after 90 days by default
  (`RESTORE_POINT_RETENTION_DAYS`), and you can delete any of them yourself.
- **Sent links:** when you send a page or a link to another of your devices, its
  address and title travel encrypted through your server. The server keeps them,
  still encrypted, until the other device has opened or refused the link, for at
  most 7 days, and then deletes them (expired ones within a day). Removing either device deletes them too.
  The server can see that one of your devices sent something to another, when,
  and when it was collected.
- **Rulesets:** the selective-sync rulesets you make in the dashboard (folders
  to keep out of sync, domains and address patterns to keep out of history). They
  are encrypted in your browser before they are sent: the server cannot read a
  ruleset's name or rules. It stores beside each one, unencrypted, its random
  identifier, a revision number, when it changed, its size, whether it is the
  account's default one, and which of your devices it is assigned to. Your devices
  keep the rulesets assigned to them, still encrypted, in their local storage, and
  apply them on the device. Rules only stop future data from being synced; they
  delete nothing.
- **Settings:** which data you sync, your tab restore policy, your history
  retention and whether automatic restore points are on.
- **Audit log:** security events such as sign-ins, device changes and password
  changes, linked to your account and device. Entries are kept for 90 days by
  default (`AUDIT_LOG_RETENTION_SECS`).

## Self-hosted retention and deletion

Data lives in the database and file store of the server you configured,
under its operator's control.

**Deleting your account.** You can delete your account at any time, yourself:
in the web dashboard under **Security → Danger zone** (you confirm with your
password and by typing `DELETE`), or with the API call
`DELETE /api/xenon/v1/auth/account` described in
[`docs/protocol.md`](docs/protocol.md). Deletion is immediate and permanent: it
removes the account and every device, synced bookmark, history entry and tab
record, and every sign-in session from the server's database, and the server
stops accepting the account's devices. Anyone running the server can also
remove an account directly from its database. Backups the server's operator
took before the deletion keep a copy until the operator's backup retention
expires, which only that operator controls. The operator can also delete an
account at your request without your password (for example when you lost
both your password and your recovery code). Because your data is encrypted
with a key only your password or your recovery code unlocks, no one can
recover a deleted account's data afterwards.

**Disconnecting a device.** "Disconnect" in the extension's settings revokes
that device on the server (when it can be reached) and deletes the extension's
local data for it. Uninstalling the extension also deletes its local on-device
storage (settings and sync cache) immediately.

## What the managed service stores

The managed service has no password and never receives your keys, your
recovery kit or anything it could decrypt your data with. Its records,
named as in [`hosted/convex/schema.ts`](hosted/convex/schema.ts):

| Record | What it holds | Readable by the service | Kept until |
| --- | --- | --- | --- |
| `accounts` | A random account ID, usage counters, linked social sign-in provider names (never OAuth profile data or tokens), the encrypted recovery kit wrap, earlier keys sealed under the current one | Counters, IDs and provider names only | You delete the account. The sign-in component's `createdUserIds` keeps the account's internal record ID, which is random and not your account ID, and never removes it; after deletion it points to nothing |
| `profiles` | The account name and picture you chose, both optional. The picture is one small square image, made in your browser from an icon or a photo. The original file, its name and its metadata are never sent. They are **not** end-to-end encrypted, so that they can show which account you are signed in to while your data is locked | Yes | You remove them, reset or delete the account |
| `sessionProofs` | Session freshness metadata (sign-in method and proof timestamp) paired with `@convex-dev/auth` sessions | Yes | 15 minutes after an email code or an app's own sign-in; otherwise 1 hour after the last renewal and 12 hours after the sign-in at most; or sign-out |
| `passkeyCeremonies` | A hash of a one-time passkey challenge, or of the one-time secret of an installed app you opened from the portal, bound to the relying party. When you are signed in, also the account and session it belongs to | Yes | 2 minutes |
| `emails` | A keyed fingerprint of your verified email address, never the address | Only whether an address matches | You remove email or delete the account |
| `emailChallenges` | A hash of a one-time email code and the address's fingerprint | Yes | 10 minutes |
| `devices` | Random device IDs, public keys, key verifiers, the collections each syncs, how far each has synced, when it last sent a change and was last connected, an encrypted device name | Everything but the name | You remove the device or delete the account. Its access ends 400 days after it joined |
| `pairings` | A pending device request: random IDs, public keys and the sealed grant | Not the grant | 5 minutes |
| `listeners` | Which of your devices is connected now, and the random IDs of links on their way to and from it | Yes, no content | The device disconnects, or a few hours after it was last there |
| `links` | Pages and links you sent to another of your devices, encrypted, with the devices they are from and for, and whether they were collected | Not the address or title | The other device opened or refused it, you remove either device, or 7 days, plus a few hours until the next cleanup |
| `operations`, `objects`, `snapshots`, `earlierLayers` | Your encrypted bookmarks, tabs, settings and rules, with each change's random IDs, type, order and the device that made it | Not the content | Replaced by newer changes, or you delete the account |
| `receipts`, `charges` | Fingerprints of accepted changes, so a retry is not applied twice, and the bytes each one counts against your quota | Yes, no content | You delete the account |
| `files`, `chunks` | Encrypted restore points: their kind, size, bookmark count, digest, pinned flag and dates, and the bytes in Convex File Storage | Not the bookmarks | 90 days unless pinned or your newest, your removal, or account deletion |
| `cleanup`, `scans` | Storage IDs of bytes waiting for removal, and the sweep's progress | Yes, no content | Removed |
| `fences` | Random IDs of deleted accounts, removed devices, replaced kits and reset accounts, so a restored backup cannot bring them back | Yes | 35 days after the change, or longer if erasure is still running |
| `windows`, `capacity` | Request counts per minute and service-wide totals, with no account in them | Yes | 1 minute, or kept as totals |
| `health` | The latest result of each of the service's checks of itself, when it was measured, and how many code emails failed since. The checks use made-up data and no account | Yes | Replaced by the next check |
| `metrics`, `reports` | Daily totals, such as accounts created or changes accepted, with no account, device or time finer than the day | Yes | 14 days |

**Residual metadata.** Encryption hides content, not activity. The service
can see when each of your devices connects and writes, how many changes and
bytes it sends, which device approved another, and the size and dates of
restore points. It cannot read bookmark titles, web addresses, history, tab
contents or device names. It can see the account name and picture
if you set them, so choose ones you are comfortable sharing with it. It processes an email address when you enter one.

**Optional social sign-in.** If you choose to sign in with Apple, Google or
GitHub, that provider learns that you signed in to Xenon Account at that
time. Xenon asks Apple and Google for your account ID only. GitHub has no
narrower permission, so a GitHub sign-in also returns your public profile and
email addresses. Xenon receives this through `@convex-dev/auth`'s isolated
OAuth components, stores only the provider account ID linked to your random
account ID, and discards everything else, including OAuth tokens. At
`@convex-dev/auth@2.1.0`, expired OAuth authorization-request hashes and
encrypted one-time ticket rows in those components are not yet swept
automatically. Social sign-in never receives or unlocks your encrypted data.

**Optional email.** When you request a code, the service uses the address
you enter and keeps a keyed fingerprint to recognize it on later requests.
It sends the address and the message with the code to Resend. The message
contains no links and loads nothing when you open it: its logo is attached.
Open and click tracking are off. Removing the address clears the
account lookup. Resend keeps its own records as described below.

**Deleting your account.** Deletion ends sign-in and device access immediately.
Background jobs remove account records and encrypted files. One row is not
removed: the sign-in component's `createdUserIds` keeps the deleted account's
internal record ID, which is random, is not your account ID and points to a
record that no longer exists, so it identifies nothing. Daily production
backups include File Storage and expire after 7 days. A copy made before
deletion can contain the encrypted data and readable metadata listed above
until it expires. Restricted records of deletions and revocations contain
random IDs so that a [restore](docs/deployment.md#incidents-and-restore)
can reapply them before access resumes. The service copies the record type, random ID, change time and expiry
to a separate restricted Convex deployment. Both copies use the same
35-day window. The service keeps an unfinished erasure record until
cleanup succeeds.
Daily totals have no account identifier to trace or remove.

## Providers of the managed service

The account portal is separate from the account API.
Serving requests requires network information such as an IP address.
Application retention limits do not determine how long providers keep
edge, diagnostic or abuse-prevention records.

| Provider | What it processes | Retention |
| --- | --- | --- |
| [Convex](https://www.convex.dev/legal/privacy) | Account service and encrypted files in Northern Virginia, US. Cloudflare handles incoming traffic. | [Daily backups](https://docs.convex.dev/database/backup-restore) expire after 7 days. Request and edge log retention remains _to be confirmed_. |
| [Vercel](https://vercel.com/legal/privacy-notice) | Serves the portal's files over its global network. The portal sends account requests directly to Convex. | Request and IP log retention remains _to be confirmed_. |
| [Cloudflare](https://www.cloudflare.com/privacypolicy/) | Serves the [status page](#the-status-page) over its global network. | Request and IP log retention remains _to be confirmed_. |
| [Resend](https://resend.com/security/gdpr) | Processes recipients, messages and delivery logs in the US. TypeSafe checks a sample for spam and phishing without retaining it. | Messages and logs last 30 days. Resend reports 7-day backups. Hard bounces and complaints can leave an address on its [suppression list](https://resend.com/changelog/suppression-list-support) until removed. |
| [PostHog](https://posthog.com/docs/privacy/data-storage) | Receives aggregate events in its US region. | The event retention setting is 12 months. Older events are removed during monthly cleanup. Existing event backups can persist for about two more weeks. |

Deleting a Xenon Account does not delete a delivered message from your
mailbox or instantly erase a provider's logs. For questions about removal,
[contact us](#contact). Providers publish their subprocessors separately.
See [Convex](https://www.convex.dev/legal/subprocessors),
[Vercel](https://vercel.com/legal/sub-processors),
[Cloudflare](https://www.cloudflare.com/gdpr/subprocessors/),
[Resend](https://resend.com/legal/subprocessors) and
[PostHog](https://posthog.com/subprocessors).

## The status page

`status.xenonbrowser.com` runs on Cloudflare, apart from the account service.
It holds the results of its own checks and the incidents we post, and nothing
about you: no account data, no visitor records and no cookies. Your choice of
theme stays in your browser.

## Analytics and tracking

The extension, the dashboard, the account portal, the status page and a
self-hosted server contain no analytics, telemetry, crash reporting or
advertising code of any kind.

The managed account service counts what it does (for example accounts
created, operations accepted, requests refused) as daily totals. It can
send those totals to a PostHog Cloud project with no person profile, no
location lookup or customer identifiers. Reports use a single service ID
and a batch ID derived from the UTC day. They contain no device IDs, account
IDs, email addresses, client IPs, URLs, titles or individual event times. Totals are rounded down to tens,
so a total below 10 is never sent, and nothing is sent while the service has
fewer than 10 accounts. See
[`docs/analytics.md`](docs/analytics.md) for every name it sends.

## Running without the managed service

A self-hosted server needs none of the managed service's providers. It
never contacts the managed Xenon Account service, Convex, Vercel, Resend or
PostHog, and its dashboard loads only from the server itself. The extension
connected to it talks only to that server.

## Changes to this policy

Changes will be made via pull requests to this file in the
[Xenon Sync repository](https://github.com/xenonbrowser/sync), visible in
its commit history.

## Contact

Open an issue at
[github.com/xenonbrowser/sync](https://github.com/xenonbrowser/sync/issues)
for privacy-related questions. For security issues, see
[`SECURITY.md`](SECURITY.md).
