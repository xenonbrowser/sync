# Aggregate reporting for managed accounts

The managed Convex backend (`hosted/`) counts what the service itself does
and sends daily totals to a dedicated PostHog Cloud project. It answers
adoption, feature usage and reliability questions without an event stream,
a profile or anything that identifies a person, an account or a device.
Custom installations (`server/`), the extension and the dashboard send
nothing.

[`hosted/convex/metrics.ts`](../hosted/convex/metrics.ts) owns the schema
and the export. [Encryption §10.4](encryption.md#hosted-account-implementation)
lists aggregates among the data the service keeps.

## How totals are made

- **Counted where the effect commits.** Each counter is incremented in the
  Convex transaction that commits what it counts. A refused request commits
  its refusal and nothing else, an aborted transaction counts nothing, and an
  exact retry of an accepted operation counts as `operations.duplicate`, never
  as another accepted operation.
- **Request totals.** The account HTTP router counts each admitted request
  once by route, status class and handling time, after admission. A failure
  to count never changes the response.
- **Sixteen rows per name and day.** The `metrics` table holds an
  allowlisted name, a UTC day, a shard number from 0 to 15 and a running
  total. Each count adds to a shard picked at random, so busy names do not
  serialize unrelated accounts' writes, and the report sums the shards.
  Nothing else: no account, device, request, address, network address or
  precise time.
- **Gauges at day close.** Account totals, the connected-device distribution
  and storage describe the moment a closed day is sealed for export. With
  export on, that is two hours after midnight UTC. A day sealed more than
  six hours after it closed (export was off, or an earlier day's send kept
  failing) carries its counters but no gauges, so current values never pose
  as an earlier day's. Days left unsealed for 14 days are discarded.
- **Strict schema before export.** The report is built only from names in
  the dictionary below. Every value is rounded down to a multiple of 10, byte
  totals after conversion to whole MiB, and a value that rounds to zero is
  left out. Rounding hides small values and the small differences between
  related ones, such as all accounts and accounts with email. A day is not
  reported if the deployment had fewer than 10 accounts when it was sealed,
  and nothing is sent while it has fewer than 10 now. A last check refuses the
  whole report if any field falls outside the schema; nothing is sent.
- **One event per day.** The export runs every day at 02:00 UTC and sends each closed day as one
  `xenon_sync_daily_totals` event with the fixed distinct ID
  `xenon-sync-service`, a timestamp at midnight UTC and a UUID derived from
  the day. Person processing and GeoIP enrichment are disabled in every
  event (`$process_person_profile: false`, `$geoip_disable: true`).
- **Retries count once.** A failed send keeps the day and the next
  pass sends the identical event again. If the provider stored the first
  attempt but its reply was lost, PostHog keeps one event per UUID.
- **Bounded retention.** A reported day is deleted from Convex. Totals that
  were never reported (export disabled or the provider down) are deleted
  after 14 days.
- **Isolated from Sync.** Export runs in its own scheduled action. Counting
  never depends on the provider, and an unreachable provider never delays or
  fails a sign-in, sync write or restore.

## Configuration

Export is off until both settings are present and valid. Set them in the
Convex dashboard of the managed deployment, never in a repository or a
client build.

| Setting | Effect |
| --- | --- |
| `XENON_POSTHOG_KEY` | The project API key (`phc_…`) of a PostHog project used only for this deployment. Never a personal API key. |
| `XENON_POSTHOG_HOST` | The project's ingestion origin, for example `https://eu.i.posthog.com`. HTTPS only, no path or credentials. |

Use separate PostHog projects for staging and production, and none for
tests or previews: the test suite replaces PostHog with a fake transport
and sends nothing. Configure the project before setting the key; this
repository does not change a live project:

- Add no PostHog snippet, SDK, autocapture, session replay, surveys, heatmaps,
  feature flags or web analytics to any Xenon Sync page or client.
- Turn on "Discard client IP data". The service sends from Convex, so the
  only address PostHog sees belongs to the provider.
- Leave the GeoIP transformation off and do not add destinations, exports
  or data warehouse sources to the project.
- Restrict project access to people who operate the service.

## Data dictionary

Counters are totals for one UTC day. Gauges are measured when the day is
sealed. The unit says what was counted: an account, a device, a request, an
operation the service performed or refused, a restore point, a receipt
slot, a minute or a MiB. None counts people.

### Accounts and sign-in

| Name | Kind | Unit | Meaning |
| --- | --- | --- | --- |
| `accounts.created` | counter | accounts | Registrations (passkey or social login) that created an account. |
| `accounts.deleted` | counter | accounts | Account deletions whose erasure finished. |
| `accounts.reset` | counter | accounts | Vaults started over (erased, account kept). |
| `sessions.passkey` | counter | sessions | Management sessions opened with a passkey, registration included. |
| `sessions.apple` | counter | sessions | Management sessions opened with Sign in with Apple. |
| `sessions.google` | counter | sessions | Management sessions opened with Google. |
| `sessions.github` | counter | sessions | Management sessions opened with GitHub. |
| `sessions.email` | counter | sessions | Management sessions opened with an email code. |
| `sessions.handoff` | counter | sessions | Management sessions an installed client opened with the portal's authorization. |
| `oauth.linked` | counter | accounts | Social sign-in providers linked onto an account. |
| `oauth.removed` | counter | accounts | Social sign-in providers unlinked from an account. |
| `email.linked` | counter | accounts | Addresses verified onto an account, at signup or later. |
| `email.removed` | counter | accounts | Addresses removed from an account. |
| `accounts.total` | gauge | accounts | Accounts, excluding those being deleted. |
| `accounts.with_email` | gauge | accounts | Accounts with a verified address (email signup). |
| `accounts.without_email` | gauge | accounts | Accounts without one (email-free signup). |

### Devices, pairing and recovery

| Name | Kind | Unit | Meaning |
| --- | --- | --- | --- |
| `devices.enrolled` | counter | devices | Device grants created, by claiming a vault, pairing or recovery. |
| `devices.refused_quota` | counter | operations | Enrollments refused at the device limit. |
| `devices.revoked` | counter | devices | Devices removed. |
| `keys.rotated` | counter | operations | Fresh roots installed after a removal. |
| `pairing.requested` | counter | operations | Pairing requests opened. |
| `pairing.limited` | counter | operations | Pairing requests refused at the live-request limit. |
| `pairing.approved` | counter | operations | Requests approved by a trusted device. |
| `pairing.denied` | counter | operations | Requests denied by a trusted device. |
| `pairing.collected` | counter | operations | Approved requests collected, each enrolling a device. |
| `pairing.expired` | counter | operations | Requests that ended unused: removed at expiry, voided by a revoked approver, or by a new generation (key rotation, reset or deletion). A denied request counts only as denied. Each counts once. |
| `recovery.released` | counter | operations | Recovery kit wraps released to a matching proof. |
| `recovery.completed` | counter | operations | Recoveries that enrolled a device and replaced the kit. |
| `recovery.refused` | counter | operations | Recovery proofs that did not match the current kit. |
| `kits.confirmed` | counter | operations | Kits confirmed for the first time. |
| `kits.replaced` | counter | operations | Kits replaced from an installed client. |
| `accounts.devices.0`, `accounts.devices.1`, `accounts.devices.2`, `accounts.devices.3_4`, `accounts.devices.5_8`, `accounts.devices.9_plus` | gauge | accounts | Connected-device distribution: accounts by enrolled device count. |

### Replication

Operation categories are the four collections the service already sees in
clear text. Object content, titles and URLs stay encrypted.

| Name | Kind | Unit | Meaning |
| --- | --- | --- | --- |
| `operations.accepted.bookmarks`, `operations.accepted.tabs`, `operations.accepted.settings`, `operations.accepted.rules` | counter | operations | Operations accepted into the log, by collection. |
| `operations.duplicate` | counter | operations | Exact retries of accepted operations, answered from their receipt. |
| `operations.rejected.<reason>` | counter | operations | Refused operations by protocol reason, one name each: `operations.rejected.unsupported_collection`, `operations.rejected.invalid_operation`, `operations.rejected.invalid_revision`, `operations.rejected.invalid_envelope`, `operations.rejected.operation_conflict`, `operations.rejected.sequence_retired`, `operations.rejected.sequence_out_of_order`, `operations.rejected.rotation_required`, `operations.rejected.batch_blocked`, `operations.rejected.invalid_owner`, `operations.rejected.revision_conflict`, `operations.rejected.cursor_exhausted`, `operations.rejected.restore_required`, `operations.rejected.storage_quota_exceeded`. |
| `operations.upload_mib` | counter | MiB | Encrypted envelope bytes of accepted operations. |

### Restore points, storage and transfer

| Name | Kind | Unit | Meaning |
| --- | --- | --- | --- |
| `points.published.manual`, `points.published.scheduled`, `points.published.pre_restore`, `points.published.pre_import`, `points.published.pre_resync`, `points.published.mass_delete` | counter | points | Restore points published, by kind. |
| `points.refused.restore_point_recent`, `points.refused.restore_point_limit`, `points.refused.upload_pending`, `points.refused.storage_quota_exceeded` | counter | operations | Uploads refused by a restore point quota. |
| `points.failed` | counter | points | Uploads that lost a chunk in storage or did not match their digest. |
| `points.restored` | counter | points | Restores applied from a point. |
| `points.removed` | counter | points | Points removed by a client. |
| `points.evicted` | counter | points | Older points evicted to fit a new one. |
| `points.expired` | counter | points | Unpinned points removed by retention. |
| `points.stage_expired` | counter | points | Unfinished uploads expired. |
| `transfer.upload_mib` | counter | MiB | Restore point chunk bytes stored. |
| `transfer.download_mib` | counter | MiB | Restore point chunk bytes served. |
| `storage.read_failed` | counter | operations | Chunk reads refused because stored bytes were missing or altered. |
| `storage.write_failed` | counter | operations | Chunk writes that File Storage failed. |
| `storage.cleanup_failed` | counter | operations | Removals of retired bytes that failed and will be retried. |
| `storage.used_mib` | gauge | MiB | Charged replication bytes plus published restore point bytes, summed over accounts. |
| `storage.reserved_mib` | gauge | MiB | Cleanup reservations of live replicated objects, summed over accounts. |
| `storage.receipt_slots` | gauge | slots | Receipt slots in use, summed over accounts. |

### Requests and availability

| Name | Kind | Unit | Meaning |
| --- | --- | --- | --- |
| `requests.<route>.<outcome>` | counter | requests | Admitted account HTTP requests. |
| `requests.latency.lt_100ms`, `requests.latency.lt_300ms`, `requests.latency.lt_1s`, `requests.latency.lt_3s`, `requests.latency.ge_3s` | counter | requests | Handling time of admitted requests, after admission. |
| `requests.limited_minutes` | counter | minutes | Rate windows that filled. Requests refused in a full window are not counted individually. |
| `service.heartbeat_minutes` | counter | minutes | Minutes covered by the service's own [checks](deployment.md#service-health). The status page starts one every minute. |

`<route>` is one of `begin`, `finish`, `inventory`, `logout`, `renew`, `email_begin`,
`email_finish`, `email_remove`, `passkeys_begin`, `passkeys_remove`, `oauth_begin`,
`oauth_finish`, `oauth_remove`, `handoff_begin`, `handoff_finish`, `vault_initialize`, `recovery_begin`,
`recovery_finish`, `pairing_begin`, `devices_revoke`, `reset_begin`,
`reset_finish`, `delete_begin` and `delete_finish`. `<outcome>` is the status
class: `ok` (2xx), `denied` (401), `limited` (429), `unavailable` (503),
`refused` (other 4xx) or `failed` (5xx).

## Dashboard definitions

Create each insight in the dedicated project as a Trends insight on the
`xenon_sync_daily_totals` event, aggregated by **property value sum**,
interval **day**. Values are multiples of 10 rounded down; a missing
property means a value below 10.

| Dashboard | Insight | Properties |
| --- | --- | --- |
| Adoption | Accounts | `accounts.total`, `accounts.with_email`, `accounts.without_email` |
| Adoption | Signups and deletions | `accounts.created`, `accounts.deleted`, `accounts.reset` |
| Adoption | Connected devices | `accounts.devices.0` through `accounts.devices.9_plus`, as a stacked bar |
| Adoption | Sign-in by method | `sessions.passkey`, `sessions.apple`, `sessions.google`, `sessions.github`, `sessions.email`, `sessions.handoff` |
| Feature usage | Operations by collection | `operations.accepted.bookmarks`, `operations.accepted.tabs`, `operations.accepted.settings`, `operations.accepted.rules` |
| Feature usage | Restore points | `points.published.*`, `points.restored` |
| Feature usage | Pairing and recovery | `pairing.requested`, `pairing.collected`, `pairing.denied`, `pairing.expired`, `recovery.completed`, `recovery.refused` |
| Reliability | Request outcomes | `requests.<route>.ok` against `denied`, `refused`, `unavailable` and `failed` for the same route |
| Reliability | Request latency | `requests.latency.*`, as a stacked bar |
| Reliability | Refused operations | `operations.rejected.*`, `operations.duplicate` |
| Reliability | Storage faults | `storage.read_failed`, `storage.write_failed`, `storage.cleanup_failed`, `points.failed` |
| Reliability | Availability | `service.heartbeat_minutes` (1,440 is a full day), `requests.limited_minutes` |
| Capacity | Storage and quotas | `storage.used_mib`, `storage.reserved_mib`, `storage.receipt_slots`, `operations.rejected.storage_quota_exceeded`, `devices.refused_quota`, `points.refused.*` |
| Capacity | Transfer | `operations.upload_mib`, `transfer.upload_mib`, `transfer.download_mib` |

Do not build funnels, retention, paths, cohorts or person views: the
project has no people, sessions or event sequences to build them from.

## What stays unobservable

- **Active people.** There is no last-active field and no per-account
  event, so daily, weekly or monthly active users cannot be computed.
  Counts are operations and accounts, never people; one person may hold
  several accounts and passkeys.
- **Anything inside the encryption.** Bookmark, tab, setting and ruleset
  content, which features a ruleset uses, restore point contents and
  bookmark counts, account names and device labels.
- **Send Tab.** [Encryption §10.4](encryption.md#hosted-account-implementation)
  rules out analytics for live Send Tab, so frames are not counted at all.
- **Queries.** Convex queries cannot write, so reads are not counted: change
  feeds, snapshots, user export pages, vault state, pending pairings, usage
  and the version offer. Use the Convex dashboard for their volume.
- **Function latency inside Convex.** A Convex mutation sees one clock time
  for its whole run, so only the account HTTP routes report latency. Sync
  mutation latency stays in the Convex dashboard.
- **Rate-limited requests.** Only full rate windows are counted, so a
  flood of refused requests cannot add writes.
- **External availability.** The heartbeat shows that the status page reached the service. Whether
  clients could reach the service belongs to the public status page. The
  [self-checks](deployment.md#service-health) it reads are not counted here.
- **Exact or small numbers.** Values are rounded down to tens, and nothing
  is sent while the deployment has fewer than 10 accounts.

## Testing

[`hosted/tests/metrics.test.ts`](../hosted/tests/metrics.test.ts) drives
real accounts, devices and sync writes through a fresh `convex-test`
deployment, replaces PostHog with a fake capture endpoint at `fetch`, and
compares the captured payload with the expected totals. It covers retries,
refusals, an unreachable provider, a lost reply, suppression, the schema
check, destination validation, retention and this dictionary.
