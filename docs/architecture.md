# Xenon Sync Architecture

The diagram and component inventory describe the current single-instance
Rust service. [Profile capabilities](#profile-capabilities) separates it from
planned combinations and defines where providers can be exchanged.

```text
                         Internet
                            |
                            | HTTPS
                            v
                  +--------------------+
                  | Reverse Proxy      |
                  | Caddy/Nginx/etc.   |
                  +---------+----------+
                            |
              +-------------v-------------+
              |  web (nginx)              |
              |  dashboard static files   |
              |  /api/* -> server         |
              +-------------+-------------+
                            |
              +-------------v-------------+
              |      Xenon Sync Server     |
              |                           |
              | REST API (/api/xenon/v1)        |
              | WebSocket (/api/xenon/v1/ws)    |
              | Authentication            |
              | Sync Protocol             |
              | Device Management         |
              | Conflict Processing       |
              +-------------+-------------+
                            |
                     +------v------+
                     | PostgreSQL  |
                     | or SQLite   |
                     +-------------+


              +-----------------------------+
              |                             |
              v                             v
       +---------------+             +---------------+
       | Browser #1    |             | Browser #2    |
       |               |             |               |
       | MV3 Extension |             | MV3 Extension |
       +---------------+             +---------------+
```

Browsers and the dashboard reach the server only through `web`'s nginx, which
serves the dashboard and proxies `/api/*` to `server`. `server` and `postgres`
publish no ports to the host in the Compose stacks. See
[`deployment.md`](deployment.md) for the topologies this supports.

## Components

### Server (`server/`)

Rust + Axum + Tokio + SQLx with PostgreSQL or SQLite. Modules:

- `auth/` — account authentication (Argon2id, sessions, CSRF), and the
  signing and verification of device access tokens.
- `devices/` — device registration, credential issuance, refresh and
  revocation, listing and rename.
- `sync/` — operation upload/download, cursors, conflict resolution,
  snapshots, tombstone/compaction policy, statistics and per-account settings.
- `restore_points/` — storage, listing, pinning and eviction of encrypted
  bookmark restore points (opaque blobs; the server never reads them).
- `rulesets/` — storage of encrypted selective-sync rulesets and their device
  assignments ([`protocol.md`](protocol.md) §17; the server never reads them).
- `backup/` — scheduled, encrypted database backups, the `backup-now`,
  `list-backups`, `restore-backup` and `migrate` commands, and the read-only
  backup status for the dashboard ([`deployment.md`](deployment.md#backups)).
- `websocket/` — change-available broadcast, plus per-device push of
  sent links, which wait encrypted in the database until their device
  acknowledges them.
- `crypto/` — server-side primitives only (Argon2id hashing, HMAC/token
  signing); never handles E2E payload plaintext.
- `middleware/` — client IP resolution and rate limiting.
- `database/` — the operations exposed by `AppState.db`. SQLx compiles shared
  transactions for each concrete driver. The adapters own schema migrations,
  locking, batch writes, pruning and backup formats.
- `files.rs` — where snapshot and restore point bytes are kept: the
  `FileStore` interface, the provider `FILE_STORAGE` selects, and the checked
  read every stored file passes through.
- `audit.rs` — security-event audit log.
- `housekeeping.rs` — periodic cleanup of expired credentials and web sessions,
  old audit rows, ephemeral tombstones, stale history buckets, expired
  restore points and unreferenced files.
- `config.rs` — environment-driven configuration (validated at startup).

Background tasks run inside the server process: operation/tombstone
compaction (hourly by default), housekeeping (daily by default) and, when
enabled, backups (daily by default). CORS,
request timeouts and response compression are layered in `lib.rs`.

### Extension (`extension/`)

TypeScript + Manifest V3 + Vite. Modules mirror the protocol's domains:
`background/` (service worker orchestration, alarms-based sync scheduling),
`sync/` (queue, cursor, conflict application), `bookmarks/`, `history/`,
`tabs/` (tabs, windows and tab groups), `send-tab/` (sending a page or link to
another device and opening one received), `restore-points/` (building,
encrypting, planning and applying bookmark restore points), `rulesets/`
(fetching, decrypting and enforcing selective-sync rules), `storage/`
(IndexedDB access layer),
`crypto/` (key derivation and XChaCha20-Poly1305 E2E encryption), `api/` (typed
REST and WebSocket client, and the check that a service is compatible),
`hosted/` (the Xenon Account service: device enrolment, recovery kits, key
rotation, collection choices and the first merge, changes, restore points and
the live subscription, in the shapes `sync/` and `api/` already use), `portal/`
(the account portal's bridge), `popup/` (the extension's whole UI, including
settings) and `util/`. `DeviceRecord.profile`
selects the service: `hosted`, or a custom server when it is absent.

### Web (`web/`)

React + TypeScript + Vite + Tailwind. Pages: login, password recovery,
dashboard, Vault (read-only view of the decrypted data), devices, sync
settings, rulesets, restore points, backups (read-only) and security. Talks to the same `/api/xenon/v1` REST surface as the
extension, using cookie-based web sessions instead of device credentials. Key
derivation happens in the browser (`web/src/crypto/`), so the password never
reaches the server.

`vite build --mode hosted` (`pnpm run build:hosted`) builds the hosted account
portal from its own entry, `web/src/hosted/`, for Vercel. It shares the layout,
design system and locales, but has no key or decryption code: it calls
only the managed account API (protocol §18.2) with an in-memory session and
hands key creation, pairing, recovery and restore to an installed client. Its
Vault page shows and edits the synced data and this browser's own bookmarks and
tabs that an installed client sends it after the user approves there ([portal handoff](protocol.md#hosted-portal-handoff)).

## Data model

The server uses one database selected by `DATABASE_URL`. PostgreSQL is
the default in Compose. [SQLite](deployment.md#sqlite) uses a separate
[migration history](../server/sqlite-migrations), a unique partial index
for the account cursor, and one connection per installation. A write
transaction takes the database writer lock before checking account limits.
SQLite has the same file references and cleanup queue as PostgreSQL. With
a separate store, each snapshot part is its own file.
Its snapshots consist of ordered, independently compressed JSON arrays at
one cursor. Parts target 1 MiB before compression. A single larger object
gets its own part under the existing 256 MiB decode cap. Publication is
atomic. Readers and pruning verify the count, contiguous indices and each
digest. The client still sees one snapshot. The merge and response still
require enough memory for the account's live objects.

Existing PostgreSQL [version 1](../server/migrations/0001_init.sql)
installations keep their database configuration, migration history, inline
payloads, snapshots and restore points. No data copy is needed.
[Version 2](../server/migrations/0002_file_storage.sql) adds a file reference
and a SHA-256 beside each inline column and rewrites no row. A row holds its
bytes inline or names a file, never both. A row written under version 1 has
no digest, and its bytes are served as they are.

Handlers call a complete operation on `Database`. For an append, the adapter
reads the account and device state under lock, applies the shared decisions
in `sync/batch.rs`, and commits the log, cursor, sequence, ledgers and usage
together. The handler sends a change hint only for a committed append.
Compaction and snapshot reads use the same conflict resolution code.

Preserve account ownership,
uniqueness, deletion behavior and transactional updates. Account registration
creates the empty Default ruleset, device registration assigns it, and
revocation removes the device’s assignments.

| Table | Holds |
|-------|-------|
| `users`, `user_settings` | Accounts (email, `authKey` hash, KDF salt/parameters, wrapped account key, approval public key) and per-account sync settings |
| `devices`, `device_credentials` | Registered browsers, each with the enrolment root it descends from ([`encryption.md`](encryption.md) §9.4), and their hashed, rotating refresh credentials |
| `web_sessions` | Dashboard sessions: a hash of the session identifier, expiry, and the client's IP address and user agent |
| `sync_operations` | The append-only operation log; payloads are opaque ciphertext |
| `sync_cursors` | The per-account cursor allocator and each device's last-acknowledged cursor |
| `sync_snapshots` | Compressed merged state used to bring a device up to date, inline or as a file reference with its SHA-256 |
| `sync_objects` | A permanent ledger of which account originated which object |
| `tombstones` | Records of deleted objects |
| `sync_stats`, `history_visit_hours` | Per-account counts, restore point bytes, and hourly visit-count buckets for the dashboard |
| `bookmark_restore_points` | Encrypted, opaque snapshots of an account's bookmark tree, inline or as a file reference with its SHA-256, with kind, size, count and pinned flag ([`protocol.md`](protocol.md) §16); their byte total lives in `sync_stats.restore_point_bytes` |
| `unreferenced_files` | Files in a separate store that no row references: an upload reserved but not published, or a file whose reference was deleted. Housekeeping removes the bytes, then the record. Empty while files live in the database |
| `sync_rulesets`, `sync_ruleset_assignments` | Encrypted selective-sync rulesets and which devices each one applies to ([`protocol.md`](protocol.md) §17) |
| `auth_requests`, `auth_request_approvals` | Pending login-with-device and two-device password reset requests, and the devices that approved them ([`encryption.md`](encryption.md) §9.2, §9.4) |
| `audit_logs` | Security-relevant events |

Deleting a `users` row cascades to everything except `audit_logs`, whose rows
keep their events with the account columns nulled, and `unreferenced_files`,
which keeps a cleanup record for each file the account had in a separate
store until its bytes are removed.

## Data Flow

See [`protocol.md`](protocol.md) for the authoritative operation-log flow. In
short: browser event -> local operation -> local persistence + immediate local
apply -> upload queue -> server durable append -> WebSocket notify other
devices -> those devices pull via cursor -> apply -> advance cursor.

Everything the server stores for synced data is encrypted on the device first;
the key hierarchy is in [`encryption.md`](encryption.md).

## Deployment Topology

The custom profile runs one server process: either one container with SQLite
that also serves the dashboard, or a Docker Compose stack of `server` + `web` +
`postgres`. TLS is handled by a reverse proxy you run in front of it. The server
and the dashboard can also be run without Docker. No third-party SaaS dependency
of any kind ([where data lives](deployment.md#topology-and-where-data-lives)).

## Profile capabilities

One Xenon Sync protocol has two deployment profiles. Clients select a service,
then use its [negotiated transport](protocol.md#18-sync-profiles). These are
operator choices behind that interface. “Current” means present in this tree.
“Planned” requires a provider implementation and conformance tests before it
can be advertised.

| Profile | Transactional data | Encrypted files | Notifications | Availability |
| --- | --- | --- | --- | --- |
| Hosted, managed | Convex | Convex File Storage | Convex subscriptions | [Accounts and replication](protocol.md#hosted-replication-api), [vault lifecycle](protocol.md#hosted-vault-api), [restore points, export and deletion](protocol.md#hosted-file-api) |
| Custom, single Rust instance | PostgreSQL | Same database | WebSocket | Current default |
| Custom, single Rust instance | PostgreSQL | Filesystem | WebSocket | Current |
| Custom, single Rust instance | PostgreSQL | S3-compatible | WebSocket | Current |
| Custom, single Rust instance | SQLite | Same database | WebSocket | Supported |
| Custom, single Rust instance | SQLite | Filesystem | WebSocket | Current |
| Custom, single Rust instance | SQLite | S3-compatible | WebSocket | Current |

Custom database and file choices are independent. A configured store that
cannot open fails startup. Never silently switch store, create an empty
replacement for a missing installation, or contact hosted Sync. Keep SQL
dialects, provider IDs, bucket paths, signing and deployment credentials out
of the client contract. The managed service needs no Rust process or SQL
adapter. The custom service needs no managed dependency.

`FILE_STORAGE` names the file provider and `DATABASE_URL` the database.
Neither is derived from the other. This tree ships the `database`,
`filesystem` and `s3` providers, and both databases accept each of them.
`server/src/files.rs` holds the interface
and the two separate stores, and the
[file lifecycle fixture](testing.md#file-lifecycle-fixture) is the
conformance test each provider must pass. CI runs one scenario definition
across all seven rows and compares their outcomes; the differences it allows
between profiles are declared in
[`conformance/profiles.json`](../conformance/profiles.json)
([conformance across configurations](testing.md#conformance-across-configurations)).

### Three server responsibilities

| Owner | Input and observable result | Failure boundary |
| --- | --- | --- |
| Data | Authenticated principal and one complete operation, such as append, reserve, publish, acknowledge, revoke or erase. Returns a committed outcome or a refusal. Owns account isolation, ordering, quota and authoritative references. | Serialize competing changes to the same limits or grant. Rollback exposes no cursor, charge, reference or success hint. Resolve an unknown outcome by stable ID. |
| Files | An internal immutable file ID and opaque bytes. Stage, verify length and digest, read complete bytes, remove idempotently. | An upload may outlive its request. Only data can publish its reference. Sweep abandoned bytes after rechecking references. A missing or corrupt referenced file fails closed. |
| Notifications | A committed change hint for authorized subscribers, or an encrypted live frame for one online target. | Recheck access at delivery. Disconnect, loss and process restart lose no durable state. Live frames expire with the connection. |

[Protocol §18](protocol.md#18-sync-profiles) defines the order of effects.
These are semantic boundaries. SQLx transactions, inline snapshot bytes and
process-local sockets can satisfy them in one process. Separate file storage
needs staged publication. A native subscription can observe the committed
head directly. No provider needs a transaction spanning a socket and a file
store.

The Rust server meets the Files row this way. Every deletion path, the
account cascade included, passes through one delete trigger per referencing
table, which queues the file in `unreferenced_files` in the transaction that
hides the reference. An upload to a separate store commits a reservation
there before any byte is staged, drops a transfer that runs past a deadline
well inside that reservation, and deletes the reservation in the transaction
that inserts the reference, after checking the device's grant again. A failure on
either side of that commit leaves a record
behind, never a readable file. Housekeeping removes the bytes once their
reference has been gone for an hour, so a read already in flight finishes,
and only after checking that no row references them. Compaction reads a
snapshot kept in a separate store back before it deletes the operations that
snapshot covers, and keeps them when the file cannot be opened.
`server/src/database/files.rs` holds staging, publication and the sweep for
both SQL dialects. SQLite's one connection is the compaction transaction, so
compaction there builds the snapshot, stages its parts with no transaction
open, and builds it again in a second pass that publishes the staged files
only when it produces the same bytes.

### Upgrades and disaster recovery

Preserve the clean Xenon Sync schema and v1 wire baseline across supported
upgrades. Maintain existing account credentials, KDF parameters, wraps,
device grants, logical IDs, sequence ceilings, cursors, tombstones, assignments,
usage and encrypted bytes including inline snapshots and points. Apply
published migrations in order. A provider move requires explicit operator
selection, a consistent source cut, verification of counts, references,
digests and cursor continuity, and a rollback copy before switching writers.
Never point two independent writers at the same installation.

A user restore point is encrypted bookmark content. An operator backup is a
restricted disaster-recovery copy of the database **and** every referenced
file at one consistent cut. Preserve referenced versions through the copy.
Restore in isolation, verify integrity, reconcile later erasures and
revocations from a separately retained deletion record, invalidate obsolete
sessions and reconcile cursor ceilings before serving traffic. Refuse to
serve if that reconciliation cannot be established. An operator backup is
never a Sync export, client recovery key or migration to another profile.
