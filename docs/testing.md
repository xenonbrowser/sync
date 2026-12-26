# Testing

Where each test suite lives and how to run it. Setup and the full command list CI runs are in
[CONTRIBUTING.md](../CONTRIBUTING.md); this page points into it.

## Server (`server/`)

Integration tests are in `server/tests/`, one file per flow, with shared helpers in `server/tests/common/`. `cargo test
--locked` runs each test in its own throwaway database, so it needs a PostgreSQL 16 role that can create databases and
`DATABASE_URL` set. See [Server](../CONTRIBUTING.md#server) for starting a disposable PostgreSQL and applying the schema,
and [The SQLx offline cache](../CONTRIBUTING.md#the-sqlx-offline-cache) for the check the image build runs. Queries in
`server/tests/` use the live database and are not cached.

CI uses [cargo-nextest](https://nexte.st/) to run unit and integration tests across binaries in parallel.
It verifies the pinned Linux archive before installation and runs doctests separately. To reproduce that
split in `server/` with the version pinned in [CI](../.github/workflows/ci.yml), run
`cargo nextest run --locked` followed by `cargo test --locked --doc`. The regular local command
`cargo test --locked` still works without nextest. The per-test duration check only applies to Vitest.

### SQLite

From `server/`, run `SQLX_OFFLINE=true cargo test --locked --test sqlite_flow`
without a PostgreSQL service. This builds the same binary and exercises
the operator commands, migrations and router on temporary files. The
interruption case exits a child process with a write transaction open.
The normal server suite also runs the portable traces below on SQLite with
each provider (`files_flow::sqlite_*_lifecycle`), and its SQLite backup,
restore and upgrade cases with a separate store. The PostgreSQL cases in that test binary
use live SQLx query validation at compile time.

### Moving an installation

`server/tests/migrate_flow.rs` builds a small library through the HTTP API
and moves it with the `migrate` code: PostgreSQL with inline files to
SQLite, SQLite with files in a directory to PostgreSQL with a bucket, a
chain through every pair of file stores, a restored SQLite account's cursor
generation, a cycle through all six self-hosted configurations
(the `migration` suite [below](#conformance-across-configurations)), refused moves, a damaged source file, an interrupted transfer that
is resumed, a destination changed after the copy, and a client that connects
to the source during the copy. After each move, an old client's snapshot,
rules and restore points read back unchanged, its replayed uploads are
duplicates and its revoked device stays revoked. Extra PostgreSQL databases
are created next to the test's own and dropped at the end.

### File lifecycle fixture

[file-lifecycle-v1.json](../server/tests/fixtures/file-lifecycle-v1.json)
holds provider-neutral traces for encrypted file storage
([protocol §18.4](protocol.md#184-file-publication)): opacity, account
isolation, revoked access, repeated requests, an interrupted upload, cleanup
retries, damaged and missing bytes, account erasure and a restart.
`server/tests/files_flow.rs` runs every trace through the HTTP API: on
PostgreSQL with inline storage, a temporary directory and an S3-compatible
service started in the test process (`s3s-fs`, signing checked, no real
bucket), and on SQLite with each of the three. The S3 bucket also holds an
object outside the server's prefix, which every `stored` step checks is
still there. A trace with `stores: ["separate"]` needs a
store whose bytes can fail apart from the database, and the `database`
provider skips it. The hosted Convex service runs every trace in
[files.test.ts](../hosted/tests/files.test.ts), since File Storage keeps
bytes apart from the rows that reference them. Each planned file or
database provider reuses the file with its own adapter. A new provider is
done when every trace it allows passes.

Read it as UTF-8 JSON and reject an unknown `schema`, action or result. Each
trace starts with an empty account whose file budget is `limit` bytes,
devices `a` and `b` in it, and a device `foreign` in a second account. A
step runs as `a` unless `as` names another principal. `files` gives each
logical file's exact length. The same logical file holds different bytes in
each account. Feed each step without `expect` to the adapter and compare its
result to that field.

| Step | Adapter contract |
| --- | --- |
| `upload` | Store the file through the public write. `published`, `pending` when unfinished uploads hold the rest of the budget and the same upload is worth retrying, `interrupted` when the store failed. Repeating a published upload returns `published` and charges nothing |
| `read` | `file` only for the exact bytes that principal stored, `missing`, `denied` for a revoked device or another account, `unavailable` when the bytes are gone or fail their check |
| `remove` | Delete the file. `removed`, also when it is already gone |
| `usage` | `[committed, reserved]` bytes of the principal's account |
| `stored` | Files the provider holds, complete or partial, across all accounts |
| `revoke`, `erase` | Revoke `device`, or delete the owner's account |
| `fault`, `heal` | Make the store fail every `stage` (after keeping part of the bytes) or every `remove`, and stop doing so |
| `expire`, `sweep` | Move every pending reservation and cleanup past its deadline, and run one cleanup pass |
| `restart` | Stop the server and start a new one on the same database and file store, which it opens again. Devices keep their credentials |
| `damage`, `lose` | Flip one bit in the middle of the owner's stored file, or delete its bytes, behind the server's back |
| `inspect` | `opaque` when no response so far carried a file ID or location |

## Hosted accounts (`hosted/`)

`hosted/tests/ledger.test.ts` runs the source and the independent recovery
deployment in separate in-memory databases. It checks partial transfers,
retry, authorization, expiry and the record consumed by reconciliation.
The ledger uses the hosted workspace's pinned Convex and TypeScript packages.
For receiver changes, regenerate the checked-in bindings from `hosted/ledger/`
with `../node_modules/.bin/convex codegen --typecheck disable` targeting
the ledger deployment and run `pnpm --dir hosted run typecheck` from the root.

From the root run `pnpm --dir hosted test`. Vitest loads the real schema,
HTTP router and internal mutations into a fresh `convex-test` deployment
for each case. It enforces Convex's per-transaction limits, such as 16 MiB
read, so a function that would fail in production fails the test. The synthetic authenticator signs with disposable P-256
keys. The [relying-party fixture](../hosted/tests/relying-party.json)
models Apple associated domains and the web origin. It does not exercise
a signed application or live DNS.

The account suite consumes the hosted offer and the authorization and
charge steps of the portable rollback, grant generation and account
isolation traces. It checks the transaction boundary, including abort
and retry. [conformance.test.ts](../hosted/tests/conformance.test.ts) runs the
portable replication, quota, revocation and live-delivery traces against the
public Convex functions, and the vault tests run the pairing traces
([conformance across configurations](#conformance-across-configurations)).
[Replication tests](../hosted/tests/sync.test.ts) add the hosted-only cases:
shared reservations, ownership, tie ordering across pages, listener fencing
and long histories. They read the subscription query at commit boundaries.

[Native sign-in tests](../hosted/tests/native.test.ts) play the
[recorded examples](#native-sign-in-examples) without an `Origin` header, for
Apple, Google and GitHub. Fake providers check the PKCE verifier, and their
answers pass through the real callback of each `@convex-dev/auth` component.
They also show that such a session may make every call that needs a strong one.

[Email tests](../hosted/tests/email.test.ts) replace Resend with a fake
transport that records each message, optionally before failing, so no mail
is sent. They cover both signup paths, uniform replies, attempt and live-code
limits, expiry, single use, ambiguous delivery, fresh proof, conflicts,
removal, account erasure and key rotation, and search function arguments,
rows, scheduled jobs, responses and console output for the address and code.
[Health tests](../hosted/tests/health.test.ts) call the service as the status
page does. They break each part it
checks (token verification, database writes, File Storage and Resend) and read
the public address. They cover the key, recovery, results that are too old, what the
checks leave behind, how often mail goes out, and the log.
[Vault tests](../hosted/tests/vault.test.ts) simulate installed clients
and the portal with disposable P-256, HKDF and ChaCha20-Poly1305 keys in
the test. They cover QR and manual pairing with matching phrases, key
substitution, denial, expiry and one-time collection through the portable
pairing traces. They also cover kit confirmation, recovery and superseded
kits, removal with rotation, generation fences, sealed labels and reset
with resumable erasure, and search rows, scheduled jobs and console output
for every secret, code and root.
[File tests](../hosted/tests/files.test.ts) add chunked uploads, resumption,
repeated and conflicting chunks, digests, stage expiry, revocation during an
upload, eviction, global capacity, retention, scheduled points and a fresh
synthetic client rolling bookmarks back to a point the service cannot read.
Storage faults are injected at the File Storage syscalls of `convex-test`.
[Erasure tests](../hosted/tests/erasure.test.ts) cover the encrypted export,
deletion, erasure through storage failures and repeated passes, and an
operator backup restored into a fresh deployment and reconciled.
[Capacity tests](../hosted/tests/capacity.test.ts) show that a write inside
its account's lease needs no shared row, that each account's device calls
share one token bucket whose refusal writes nothing, that two accounts
competing for the last global bytes or receipts get one acceptance and one
`storage_quota_exceeded`, and that returned slack keeps every lease plus the
unleased pool equal to the global limits.
[Metrics tests](../hosted/tests/metrics.test.ts) replace PostHog with a
fake capture endpoint at `fetch` and compare its payloads with expected
totals. They cover retries, refusals, an unreachable provider, a lost reply,
low-volume suppression, the schema check and retention
([aggregate reporting](analytics.md)).

For an additional bundle check in a fresh local checkout with no deployment
configured, run these from `hosted/`:

```sh
export CONVEX_AGENT_MODE=anonymous
pnpm exec convex dev --once   # creates the local deployment, then stops at the unset AUTH_* variables
printf 'AUTH_%s=\n' APPLE_CLIENT_ID APPLE_TEAM_ID APPLE_KEY_ID APPLE_PRIVATE_KEY \
  GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET |
  pnpm exec convex env set
pnpm exec convex dev --once
```

This downloads the local backend and regenerates the committed bindings under
`convex/_generated/`. An empty value leaves that provider off. Do not use a
linked cloud project or production data for validation.

## Extension (`extension/`) and dashboard (`web/`)

Unit tests sit beside the code as `*.test.ts` (and `*.test.tsx` UI tests in `web/`) and run with `pnpm test` (Vitest). Each client also runs `pnpm run
typecheck` and `pnpm run build`, and `pnpm lint` and `pnpm fmt:check` at the repository root check both; see [Extension](../CONTRIBUTING.md#extension) and
[Web dashboard](../CONTRIBUTING.md#web-dashboard). In `web/`, `pnpm run design:static` exports the pinned `@xenonbrowser/design` static bundle and `pnpm run design:check` runs the offline Playwright browser audit across production CSP headers, light/dark themes, RTL Arabic, 200% text, reduced motion, print isolation, `/sync/` subpath builds, and the phone/iPhone Duo viewport matrix. It also builds the hosted account portal and serves it under `web/vercel.json` against a synthetic account service, its live connection in `web/design-check/live-service.mjs` and the synthetic installed client in `web/design-check/handoff-receiver.ts`, which the portal's UI tests (`web/src/hosted/App.test.tsx`) use too. In `extension/`, `pnpm run design:check` checks both built packages the same way with the synthetic `chrome` API and account service in `extension/scripts/design-fixtures.mjs`. The translation tests in both clients fail when a language's keys,
placeholders or plural forms differ from English ([Translations](../CONTRIBUTING.md#translations)).

The extension's Xenon Account tests in `extension/src/hosted/account-*.test.ts` run whole extension workers, each with a
Chromium or Firefox browser of its own, against the real functions of `hosted/convex` in the same process
(`extension/src/test-support/hosted-service.ts`). Only the browser API, the network between the two and Convex's client
library are stand-ins. A test can lose a reply, close a worker in the middle of a request or take a browser offline, and
can read everything that was sent.

`hosted/tests/privacy.test.ts` fails when
[PRIVACY.md](../PRIVACY.md)'s inventory of the managed service and its tables differ.

`pnpm run test:e2e` in `extension/` drives the built extension in two throwaway browser profiles against a local Compose
stack of its own; only the [handoff](handoff.md) runs it in CI. `pnpm run test:e2e:hosted` does the same for Xenon
Accounts, with the built account portal and a local Convex backend it starts and removes itself. On Linux it also signs
in with stand-ins for Apple, Google, GitHub and Resend, and checks what the service counts for PostHog
(`extension/e2e/providers.mjs`). CI runs it as the `e2e` suite, once more with Firefox as the second browser. The steps are in [Extension](../CONTRIBUTING.md#extension), and
[browsers.md](browsers.md) records the browsers both were run in.

`pnpm run package` in `extension/` builds both packages, checks them against `extension/targets.ts` and
`extension/store/listing.json`, and rebuilds them from their source archive. CI runs it in the `extension` suite.

## Single-container image

`standalone/check.sh` runs the [quick start](installation.md#quick-start-one-container-with-sqlite)
against the image `docker buildx bake` builds, on throwaway volumes: the refused volumes and
settings, first start and health check, an account's records, files, settings and device token
across recreation, closed registration, a missing or replaced key, a backup restored into a fresh
volume with the documented commands, a WebSocket and HSTS through a Caddy HTTPS proxy, the
dashboard's styles, fonts and images with every other host unreachable, against the workspace's
design pin, and an image that names no managed service, Convex, Vercel, Resend or PostHog host. Its
record is the encrypted bookmark of `web/src/vault/fixtures/extension-vectors.json`:
`standalone/open-bookmark.mjs` opens it with the fixture's synthetic key after upload and again
after the restore. Set `XENON_SYNC_IMAGE` to check another tag, and `XENON_SYNC_PREVIOUS_IMAGE` to
start the installation on an earlier build and upgrade it to the checked one. It needs Docker,
`curl`, `jq` and the installed pnpm workspace, and pulls `caddy:2-alpine`. CI does not run it. `pnpm run test:e2e` in `extension/` also runs against the
image: set `XENON_SYNC_E2E_URL` to its origin.

## Conformance across configurations

One scenario definition runs on all seven configurations from
[profile capabilities](architecture.md#profile-capabilities): hosted
(Convex with File Storage and subscriptions) and PostgreSQL and SQLite with
`database`, `filesystem` and `s3` files on the Rust WebSocket service. The
scenarios are three fixtures, each read by every configuration it applies to:

| Suite | Fixture | Covers |
| --- | --- | --- |
| `protocol` | [protocol-v1.json](../web/src/vault/fixtures/protocol-v1.json) | ordering, Lamport ties, duplicate retry, offline moves and deletes, cursor catch-up after missed hints and restart, rollback, quota races, authorization, revocation and the end of live delivery, pairing, online-only tab delivery and reconnection |
| `files` | [file-lifecycle-v1.json](../server/tests/fixtures/file-lifecycle-v1.json) | opacity, file integrity, interrupted uploads, backup and restore points, deletion, erasure and retention ([above](#file-lifecycle-fixture)) |
| `migration` | [migration-v1.json](../server/tests/fixtures/migration-v1.json) | a stopped installation moving from each self-hosted configuration into the next; an old client then pulls nothing twice, its replay is a duplicate, its revoked device stays revoked and new writes are accepted |

The adapters are `server/tests/conformance_flow.rs`, `files_flow.rs` and
`migrate_flow.rs` for the six self-hosted configurations, and
`hosted/tests/conformance.test.ts`, `files.test.ts` and `vault.test.ts` for
hosted. Each asserts every step itself, so its own suite fails on a
mismatch. Fixtures hold synthetic data only: disposable keys, fixed
synthetic nonces, generated accounts, and an S3 service and PostgreSQL that
exist only for the test. No test reaches a managed service or a paid API.

Outcomes compare meaning, not storage layout. Usage is reported in fixture
bytes: each fixture byte is 8 wire bytes of envelope JSON, and the hosted
adapter removes the fixed 256-byte cleanup reserve Convex holds per live
object. Snapshots name the winning operation, not a row. Signals are the
committed heads a subscriber saw.

[`conformance/profiles.json`](../conformance/profiles.json) lists the seven
configurations and every allowed difference: a trace one profile does not
run (client-only behaviour, the custom account and revocation flow), a
step whose value is profile-specific (usage after compaction, a WebSocket
bound to its token), and hosted, which has no stopped installation to move.
Within a profile, configurations must agree on a declared step. Any other
difference is a failure.

With `XENON_CONFORMANCE_DIR` set, each adapter writes one JSON record per
trace run to `<dir>/<configuration>/<suite>/<id>.json`:
`{schema: 1, configuration, suite, trace, observed: {"<step>": value}}`.
Records hold step indexes and normalized results only, never tokens,
keys, ciphertext or account IDs, so CI can publish them as artifacts.
[`conformance/gate.mjs`](../conformance/gate.mjs) reads them and fails on a
configuration that reported nothing, a required trace or step that did not
run, an observed value that differs from the fixture, a declared trace that
ran anyway, or an outcome no fixture asks for. Its report
(`--report <file>`) names the revision the suites checked out (`XENON_CONFORMANCE_REVISION`,
else `GITHUB_SHA`; on a pull request, its merge commit) and each fixture's SHA-256, then gives
every configuration's result per trace as `passed`, `failed`, `missing` or
`declared`, for checks that need evidence matched to a revision.

To reproduce CI from the repository root, with PostgreSQL and `DATABASE_URL`
set as for the [server suite](#server-server):

```bash
export XENON_CONFORMANCE_DIR=$(mktemp -d)
pnpm --dir hosted test
(cd server && cargo test --locked --test conformance_flow --test files_flow --test migrate_flow)
node --test "conformance/*.test.mjs"
node conformance/gate.mjs "$XENON_CONFORMANCE_DIR" --report conformance-report.json
```

The gate's own tests include a deliberately failing fixture expectation,
which it must report for all seven configurations. To see the gate fail on
real outcomes, change one `expect` in `protocol-v1.json` and run the last
command again.

Self-hosted configurations send no unrequested managed traffic. The CI
`server` job runs the three Rust adapters again under `strace -f -e
trace=connect` and fails on any connection to an address other than
loopback, where the test PostgreSQL and the in-process S3 service listen,
and on any DNS lookup. To check locally on Linux, run that step's command
from [ci.yml](../.github/workflows/ci.yml) in `server/`.

In CI the `server` and `hosted` jobs upload their records, and
`conformance / gate (seven configurations)` downloads them, runs the gate
and publishes `xenon-conformance-report`.

## Deployment workflows

[`conformance/deploy.test.mjs`](../conformance/deploy.test.mjs) runs the
scripts of the [automated deployments](deployment.md#automated-deployments)
and of the [portal's build on Vercel](deployment.md#account-portal) against
stand-ins for `gh`, `curl`, `pnpm`, Convex and Vercel. It covers which commits
may deploy, the order of the steps, which command can read which credential,
the promotion and the smoke check. It also reads the workflow files for the
parts Pipeline relies on. `hosted/tests/deploy-options.test.ts` checks that the
installed Convex CLI still has the hidden option the build passes. No test
reaches a provider.

[`conformance/stores.test.mjs`](../conformance/stores.test.mjs) runs the scripts
of [`extension-stores.yml`](../.github/workflows/extension-stores.yml) against
recorded answers of the Chrome Web Store, Firefox Add-ons and Opera Add-ons. It
covers the package checks, the switch for submissions, missing settings,
refusals, staging, a run repeated after a failure, looking a version up and the
states in the release's JSON file. The first real run against each store is not
covered by any test.

## Readiness before hosted provisioning

[readiness.md](readiness.md) combines the suites above for one revision with
two synthetic protocol clients against the images both operator guides set up
(`conformance/clients.mjs`, `conformance/operators.sh`). Its report fails on a
missing, failed or mismatched result. The Readiness workflow runs it on demand.

## Handoff to the native app

[handoff.md](handoff.md) adds the installed extension with both services, its
packages and the website to that report.

## Test checks

The pre-push hook and CI use the same [shared test rules](https://github.com/MaudeCode/.github/blob/main/CI.md#test-checks).
From the repository root, set `suite` to `extension`, `web`, `hosted` or `server` and run
`pnpm exec maudecode-ci rules --config ".github/test-rules/$suite.json"`.
The extension includes both browsers and the local end-to-end test sources.
The Rust check covers integration tests under `server/tests` and flags
both imported and qualified `sleep(...)` calls.
Each baseline records matches already present when the check was introduced.
After removing one, run the same command with `--update` to lower its count.

- For waits and elapsed-time assertions, await the event or assert the work performed.
  Use Vitest fake timers for controlled time and restore them after each test.
- Restore original property descriptors after replacing built-ins. Avoid test retries.
- For an oversized test, split independent behavior or test it at a cheaper boundary.

The client and hosted CI jobs check each Vitest case against the 30-second budget in
[`.github/test-durations.json`](../.github/test-durations.json). Each job writes
one JUnit report from its normal run. Empty and missing reports fail. To reproduce
from the root, choose the client and run:

```bash
suite=extension  # or web or hosted
report=$(mktemp)
pnpm --dir "$suite" test --reporter=default --reporter=junit --outputFile.junit="$report" &&
  pnpm exec maudecode-ci test-durations --config .github/test-durations.json "$report"
```

A release that needs fresh checks on a commit from before the first test-rule
configuration runs the selected suites without the later rules and budgets.
CI checks the selected commit’s history. Removing a configuration from a
newer revision fails the check.

## Cross-client crypto fixtures

Both clients must derive, encrypt and match exactly as [encryption.md](encryption.md) specifies, so these fixtures pin
one client's real output and test the other against it:

| Fixture | Produced by | Tested in |
| --- | --- | --- |
| `web/src/vault/fixtures/extension-vectors.json` | the extension's `encryptWithSdek` / `encryptBytesWithSdek` | `web/src/crypto/*.test.ts`, `web/src/vault/decode.test.ts`, `web/src/rulesets/*.test.ts`, `extension/src/sync/record-vectors.test.ts` |
| `rulesets/fixtures/ruleset-vector.json` in `web/src/` and `extension/src/` | the dashboard's `encryptRuleset` | `web/src/rulesets/vector.test.ts`, `extension/src/rulesets/fetch.test.ts` |
| `rulesets/fixtures/matcher-vectors.json` in `web/src/` and `extension/src/` | shared matcher cases both clients must agree on | `web/src/rulesets/match.test.ts`, `extension/src/rulesets/match.test.ts` |
| `crypto/fixtures/approval-vector.json` in `web/src/` and `extension/src/` | the dashboard's `deriveApprovalPublicKey` and the extension's `signApproval` | `web/src/crypto/index.test.ts`, `extension/src/crypto/index.test.ts`, `server/src/crypto/mod.rs` |

Each fixture's `_comment` says how it was produced. Change a fixture only together with the encryption or matching
behavior it pins, and keep the web and extension copies identical.

### Hosted desktop scenarios

[desktop-v1.json](../extension/src/hosted/fixtures/desktop-v1.json) holds what a desktop browser with a Xenon Account
must show after it takes in a given log: a first merge with nested duplicates, sibling order, concurrent edits,
deletions and restores, and other devices' tabs. `extension/src/hosted/desktop-scenarios.test.ts` runs it for the
Chromium and the Firefox extension. Xenon Browser and other installed clients can run the same file. Reject an unknown
`schema`. Each scenario starts with a new account:

1. Join devices `a` and `b`, named in the order of their IDs, and append `log` step by step. `by` is the device, `at`
   the Lamport value and `do` the operation type. The step names its object under `bookmark`, `folder`
   (`bookmarkFolder`), `tab`, `window` or `tabGroup`: give each name one UUIDv7. `to` is the payload before
   encryption, empty when absent. In it, `parent`, `windowObjectId` and `groupObjectId` hold names too. `bar` and
   `other` are the fixed root folders ([protocol §1](protocol.md)).
2. Join the client under test with the bookmarks in `local`. Each line is a path of titles. A folder ends with `/`, a
   bookmark with its URL. A path means the last folder made under it.
3. Compare the merge preview with `preview`, turn on bookmarks, tabs and tab groups, sync, append `later`, and sync.
4. Compare `bar` and `other` with those folders in order, `open` with the tabs open in the client, and `elsewhere`, in
   the order of the URLs, with the tabs it lists for other devices. An absent field is not compared.

### Portable Sync vectors

Run `pnpm --dir web test src/vault/protocol.test.ts` from the repository
root. The existing cross-client Vitest suite runs the
[offline harness](../web/src/vault/protocol.test.ts) in CI. It opens real
encrypted fixtures with the existing crypto implementation and exercises
a reference model of [protocol §18](protocol.md#18-sync-profiles). A pass
establishes the contract. Provider availability requires separate integration tests.

Read [protocol-v1.json](../web/src/vault/fixtures/protocol-v1.json) and its
sibling [extension-vectors.json](../web/src/vault/fixtures/extension-vectors.json)
as UTF-8 JSON. The extension, Swift and backend compatibility suites can
consume the same files without importing dashboard code. Use only disposable
state. Fixed keys and nonces are synthetic. Never use them for live data.

- Reject unknown `schema` values, sources, actions and results. Version 1
  uses exact integers and unpadded base64url. Each named case is independent.
  Run common cases on both profiles and honor explicit `profile` restrictions.
- For `negotiation`, overlay `patch` on the named `offers` entry. Given
  `selected`, compare the transport or refusal to `expect`. The baseline
  matches the custom Xenon Sync v1 response in `server/src/lib.rs`.
- For `endpoints`, `typed` is what someone enters as the address of their own
  server. Compare the address of its descriptor to `version` and of its live
  connection to `live`, or the refusal to `expect`: `insecure` for plain HTTP to
  another computer, `invalid` for what is no address. Refuse before any request.
  The managed service's address comes with the app and is never typed.
- `customAccount.registration` is the complete custom request body. The
  adjacent password and recovery code are offline client inputs. Verify
  each proof and unwrap the same `extension-vectors.json` AK via both paths.
  For `records`, use that AK and the named bookmark or visit. A visit uses
  `historyVisit` and `visit`. Source `rotated` replaces the bookmark envelope,
  key `rotated` selects the independent AK. Check the pinned SDEK and AAD
  bytes. Override `v` or `operationType` where given. `flipFirstBit` XORs
  byte zero with 1 after decoding. Compare `plaintext` structurally against
  the original record. `unreadable` means authentication failed, distinct
  from `upgrade_required`. Apply the profile's cursor policy separately.
- For each trace start with an empty account, devices `a` and `b` (ordered
  by ID), and an unrelated principal `foreign`. Bind aliases to stable fresh
  IDs for that trace. `b` listens and pulls, `a` manages the file and sends
  to `b`. The `session` principal has account access only. Start at generation
  1. `rotate` installs the next generation for remaining devices. An omitted
  generation uses the current grant. Rotation invalidates pending requests
  and uncollected approvals. Explicitly stale grants return `denied`.
  An operation's device is its writer. `as` overrides the principal, but
  only b can resume b's subscription.
  Feed each step **without** `expect` to the adapter and compare its
  normalized result to that field. Fail on missing cases or unexpected skips.

| Trace action | Adapter contract |
| --- | --- |
| `append`, `usage` | Operation names are idempotency keys on one bookmark. Map sequence, Lamport value and kind to §3. The edit changes one field. Use the specified charge in bytes and account limit at the data boundary. `abort` rolls back before commit. Usage returns [committed, reserved]. |
| `pull`, `apply`, `disconnect`, `reconnect`, `hint` | Pull returns ordered IDs after the applied cursor. Apply persists the fetched page and returns the acknowledgement. Disconnect loses uncommitted progress. Reconnect and injected hint both pull from the acknowledgement, regardless of hint cursor. A reconnect explicitly opts in with fresh authentication. |
| `restart`, `switchAccount`, `expireSubscription` | Restart the opted-in client from durable state and reconnect. Before opt-in or after disconnect, restart stays idle. Switch toggles between the original account and a second empty, independently enrolled account, pulling on arrival. Writers and tab sends still target the original account. Expiry ends delivery and polling until reauthentication. |
| `pullCount` | Count authenticated change reads since trace start, including catch-up. Exclude fixture setup. An ignored callback makes no request. |
| `pair`, `requests`, `approve`, `expirePair`, `collect` | Open one device request for a fresh requester, list pending IDs as b, approve as b, advance past request expiry, or redeem as the requester. With `loseReply`, commit approval and disconnect b before the response. Normalize refusal of any other collector, even the approver, to `denied` without disclosing request state. |
| `compact`, `snapshot` | Advance the fixture past retention with required acknowledgements satisfied and the stale reader outside the active set. Replace the log with a snapshot of the specified byte charge and return the floor. Snapshot reconciles and returns [cursor, winning edit ID or deleted]. |
| `reserve`, `write`, `publish`, `readFile`, `expire`, `remove` | Use the file fixture's length and digest. Write the indicated prefix of the decoded bookmark ciphertext. Only a complete verified publication reads back as `file` (exact bytes). Expire abandons the stage. A new reservation after expiry gets a fresh upload ID. Remove deletes the publication. |
| `signals`, `revoke`, `send`, `receive`, `acknowledge` | Drain committed cursor hints for b under reliable test delivery, revoke b (including completion of hosted key rotation before subsequent writes), send a link to b, list what b's current connection was handed since the last `receive`, or acknowledge a link as b. A new connection is handed everything not acknowledged. Simulate loss and delay separately. |

For Convex, extension and Swift adapters, start with listener 1 active
unless `initiallyConnected` is false (no opt-in or listener yet). Number
each new listener consecutively, independent of key generation. A callback
step's optional `listener` selects the captured connection. Otherwise use
the current one. Drive periodic reads with `pull` and supply hints explicitly
instead of relying on network timing. Return `ignored` for stopped or stale
callbacks. A revoked target yields `denied` on send, distinct from
`waiting` for an authorized peer with no live channel. These normalized
results describe adapter observations and add no wire fields.

The extension reads both files. `extension/src/api/negotiate.test.ts` runs the
negotiation cases, `extension/src/popup/serverUrl.test.ts` the endpoint cases, and `extension/src/sync/record-vectors.test.ts` the custom
account and every record case through the sync engine, for a custom and a hosted
device. The traces are not run there: their steps observe a service. What they
expect of a client (lost, repeated and reordered hints, reconnection, stale
callbacks, revocation) is proven at the extension's own boundary in
`extension/src/hosted/live.test.ts`.

The production compatibility suite must drive the same cases through each
[provider combination](architecture.md#profile-capabilities) and exercise
real transactions, subscription loss, cleanup and restart. This harness
does not start a service, provision accounts or change either client.

### Native sign-in examples

[native-sign-in-v1.json](../web/src/vault/fixtures/native-sign-in-v1.json) sits
next to the [portable vectors](#portable-sync-vectors) and records how Xenon
Browser signs in ([protocol §18.2](protocol.md#sign-in-in-xenon-browser)). All of
it is synthetic. `hosted/tests/native.test.ts` plays every case against the real
service, so a changed request or reply fails there. The Swift client can answer
its own requests from the same file. Reject an unknown `schema`.

Each case is independent and starts with no accounts. `registration` says
whether signup is open. Its `steps` run in order:

| Step | Meaning |
| --- | --- |
| `path` | A POST of `body` to `basePath` + `path`, with `token` as the bearer token when given. `status` and `reply` are the answer. No request has an `Origin` header. |
| `open` | The app opens this address in the system's sign-in sheet. `as` is the identity that approves, or null when the person declines. `returns` is the callback address the app receives. |
| `mail` | The service sent `code` to this address. |
| `wait` | This many milliseconds pass. |

`issued` names the reply fields whose values the service makes up. A live run
replaces each such value wherever it appears later; all else must match exactly.
In a step with `credential`, the authenticator makes `response` from the
`challenge`, so only its fields are fixed. Cases that start with `social` are
written for GitHub. Apple and Google differ in the `provider`, the session's
`method` and the `redirect` address.
