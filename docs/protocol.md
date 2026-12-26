# Xenon Sync Synchronization Protocol

Sections 1–17 describe the **custom** Xenon Sync v1 service. [Section 18](#18-sync-profiles)
defines the shared contract and the **planned hosted** profile. Its explicit differences
take precedence for hosted clients. It does not change an existing installation.

Version: `protocolVersion: 1`, `minimumSupportedProtocolVersion: 1`, `apiVersion: v1`

The Xenon Sync HTTP and WebSocket endpoints are rooted at `/api/xenon/v1`. Accounts, recovery keys and encrypted sync records belong to a Xenon Sync installation.

This document is the single source of truth for synchronization behavior. The
server and every client (extension, and any future client) MUST implement the
rules in this document identically. Neither implementation may invent
conflict or ordering behavior independently. If server code and this document
disagree, this document wins and the code is a bug.

---

## 1. Identity

### 1.1 Object identity

Chromium-assigned IDs (`bookmark.id`, `tabs.Tab.id`, `windows.Window.id`,
`tabGroups.TabGroup.id`) are local to a single browser profile and process
lifetime. They:

- are never sent to the server as object identity
- are never used as `objectId`
- may change across browser restarts (tabs/windows) or profile operations

Every synchronized object is assigned a Xenon Sync `objectId`: a UUIDv7
(time-ordered UUID) generated locally by the device that first creates the
object. UUIDv7 is used (not v4) so that IDs are naturally sortable for
debugging and storage locality, but no code may rely on UUID ordering for
conflict resolution — only the fields in §3 may be used for that.

The extension persists a durable mapping:

```text
object_mappings: chromiumLocalId <-> objectId (per objectType)
```

This mapping is local-only and never uploaded. It is rebuilt/repaired from
the Chromium API state plus applied operations on startup if inconsistent
(see §9).

### 1.2 Device identity

A device is identified by a server-issued `deviceId` (UUID), created during
device registration (§7). The device's cryptographic key material (see
`docs/encryption.md`) is bound to this `deviceId`.

### 1.3 Object types

```text
bookmark
bookmarkFolder
historyVisit
tab
window
tabGroup
extensionMeta
extensionStorageEntry
```

---

## 2. Operation Log Model

Xenon Sync synchronizes via an append-only operation log, never by uploading
or replacing a browser profile.

```text
browser event -> Xenon Sync operation -> local queue -> server operation log -> other devices -> apply operation
```

Operations are immutable once accepted by the server (§5). Corrections are
represented as new operations (e.g. `update` then `delete` then `restore` are
three distinct operations, never edits to history).

---

## 3. Operation Schema

```json
{
  "operationId": "0198f20a-2d7b-7b43-b9cc-2d7f6a2e5e10",
  "deviceId": "0198f1d1-5e12-7a11-9d0a-2f2d1f6a7c20",
  "deviceSequence": 1842,
  "lamportTimestamp": 5031,
  "objectType": "bookmark",
  "objectId": "0198f1f2-7b9c-7d2d-ae45-2a7b2b4c8d10",
  "operationType": "update",
  "encryptionVersion": 1,
  "payload": {},
  "createdAt": "2026-09-13T00:00:00Z"
}
```

| Field                | Type          | Notes                                                              |
|----------------------|---------------|---------------------------------------------------------------------|
| `operationId`        | UUID          | Globally unique. Client-generated. Idempotency key (§6).            |
| `deviceId`            | UUID          | Set by server from the authenticated device credential, not trusted from the client body. |
| `deviceSequence`      | u64           | Per-device monotonic, never reused (§4.1).                          |
| `lamportTimestamp`    | u64           | Device logical clock at creation time (§4.2).                       |
| `objectType`          | enum string   | See §1.3.                                                            |
| `objectId`            | UUID          | Stable Xenon Sync object identity (§1.1).                             |
| `operationType`       | enum string   | Per-object-type, see §8.                                             |
| `encryptionVersion`   | u32           | `0` = plaintext (testing only), `>=1` = encrypted envelope. See `docs/encryption.md`. |
| `payload`             | object        | Opaque to the server when `encryptionVersion >= 1`. For an encrypted op this is a `docs/encryption.md` §6 envelope, currently `"v": 2` (AAD-bound to `objectType`, `objectId`, `operationType`). |
| `createdAt`           | RFC3339 UTC   | Wall-clock, diagnostics only. Never used for ordering or conflict resolution. |

Server-added, read-only-to-client field:

| Field           | Type | Notes                                             |
|-----------------|------|----------------------------------------------------|
| `serverCursor`  | i64  | Assigned at durable acceptance. See §5.             |

`deviceSequence` and `lamportTimestamp` are independent fields with different
purposes and MUST NOT be collapsed into one value:

- `deviceSequence` orders a single device's own operations and detects gaps/replays.
- `lamportTimestamp` orders causality across devices for conflict resolution (§8).

---

## 4. Sequence and Cursor Semantics

### 4.1 Device sequence

Each device owns an independent counter starting at 1, incrementing by
exactly 1 per operation it creates, persisted before the operation is
considered creatable. A sequence number is never reused, including after a
failed upload — the operation keeps its reserved `deviceSequence` and is
retried with the same value.

The server enforces `UNIQUE(device_id, device_sequence)`. Gaps are legal
(an operation that never gets created after reserving a sequence, e.g. a
crash between reservation and persistence, simply leaves a permanent gap);
duplicates of the same `(device_id, device_sequence)` with a different
`operationId` are rejected (§5).

### 4.2 Lamport timestamp

Each device maintains a Lamport clock:

```text
on local event:      clock = clock + 1; use clock
on receiving remote:  clock = max(clock, remoteLamportTimestamp) + 1
```

The clock is persisted locally and restored on startup.

### 4.3 Server cursor

The server assigns a strictly increasing, per-user, gap-free cursor
(`server_cursor`, `UNIQUE(user_id, server_cursor)`) at the moment an
operation is durably stored. The cursor is a storage/delivery ordering
mechanism only.

**The server cursor is never used as proof of causality.** Two operations
with adjacent cursors may be causally unrelated. Causality is only expressed
through `lamportTimestamp` + `deviceId` + `operationId` (§8.1).

### 4.4 Client cursor semantics

`cursor` in the download API (§10) means "the client has successfully
applied every operation up to and including this server cursor." The client
persists the new cursor only after successfully applying the batch (see
`docs/protocol.md` §9 and the extension state machine). On failure, the
client retries from the last successfully-persisted cursor — never advances
optimistically.

---

## 5. Idempotency and Immutability

- `operationId` is the idempotency key. Uploading the same `operationId`
  twice (retry after a dropped response, duplicate network delivery, etc.)
  MUST produce exactly one stored operation and exactly one logical effect.
- The server's upload handler is a transactional upsert-by-`operationId`
  read: if `operationId` already exists, return the original acceptance
  result (`serverCursor`, `status: "duplicate"`) without re-validating
  sequence/business rules or performing any state mutation.
- `sync_operations` is append-only. No `UPDATE` on payload/type/object fields
  is permitted after insert. Corrections are new operations (§2).
- The `operationId` check only covers operations still in `sync_operations`,
  which compaction prunes once an operation is folded into a snapshot. For
  most object types this is enough: the object keeps a permanent
  `sync_objects` ledger row (§8), so later operations on it still pass the
  ownership check, and a resent origination is handled like any duplicate
  create. `historyVisit` `bulkImport` is the exception (§8.3.1): it is the
  only origination-only operation type that gets a permanent `sync_objects`
  row, and a bulk chunk's `objectId` is checked against it. A retry after
  compaction, even one with a fresh `deviceSequence`, therefore still reads
  as `duplicate` and does not count the `history_visit_hours` buckets twice.

---

## 6. Object-Type Operation Vocabulary

### bookmark / bookmarkFolder

```text
create, update, move, delete, restore
```

### historyVisit

```text
visit
bulkImport
```

(History is event-oriented, not mutable — see §8.3. `bulkImport` is the
single-operation history import: one op carrying N visits, see §8.3.)

### tab

```text
create, update, close, activate, move
```

### window

```text
create, update, close
```

### tabGroup

```text
create, update, delete
```

### extensionMeta

```text
observe (records installed/enabled/disabled/version as seen locally)
```

### extensionStorageEntry

```text
set, delete
```

Unknown/future operation types MUST be rejected by strict schema validators
but MUST NOT crash processing of a batch — see §13 (Protocol Compatibility).
An unsupported-but-recognized-as-future operation type is stored (so it is
not lost for newer clients) but is not applied locally by a client that does
not understand it, and that object enters a `compatibility_pending` local
state rather than being silently dropped (never silently discard).

---

## 7. Authentication and Device Registration Flow

```text
1. Account already exists (created via the web dashboard's
   email+password registration).
2. Extension calls POST /api/xenon/v1/auth/prelogin { email } to fetch this
   account's { kdfSalt, kdfParams } — needed to derive authKey locally
   (docs/encryption.md §2). The account password itself is never sent to
   the server.
3. Extension derives authKey = HKDF(Argon2id(password, kdfSalt, kdfParams),
   "xenonsync-auth-v1") and KEK = HKDF(..., "xenonsync-kek-v1") locally.
4. Extension performs device registration with authKey in place of the
   password: POST /api/xenon/v1/devices/register
   { email, authKey, name, browser?, browserVersion?, platform?,
     extensionVersion? }
5. Server verifies authKey (hashed with Argon2id, like a password would be),
   creates a `devices` row, issues device credentials, and returns:
   { deviceId, accessToken (short-lived JWT), refreshToken (opaque,
     rotating), wrappedAccountKey, accountKeyVersion }
6. Extension unwraps wrappedAccountKey locally with KEK to recover the
   account key (AK) — see docs/encryption.md §2 — and stores it alongside
   the credentials in IndexedDB (never uploaded, never in payload logs).
```

There is no separate device key-upload step and no required authorization
by another device: `kdfSalt`/`kdfParams`/`wrappedAccountKey` are the same
for every device on the account, so any device that successfully
authenticates unwraps the same account key independently
(docs/encryption.md §2-3). A device without the password can instead be
approved by a connected one (§7.4).

All subsequent sync/API/WebSocket calls from the extension use
`Authorization: Bearer <deviceAccessToken>`, never the web session cookie.

Only the web dashboard creates accounts (docs/encryption.md §2):

```http
POST /api/xenon/v1/auth/register
Content-Type: application/json

{ "email": "...", "authKey": "...", "kdfSalt": "...", "kdfParams": {...},
  "wrappedAk": "...", "recoveryAuthKey": "...", "recoveryWrappedAk": "...",
  "approvalPublicKey": "<Ed25519 public key, base64url, 32 bytes>" }
```

`200` with the login response and the session and CSRF cookies.
`approvalPublicKey` is derived from the account key (docs/encryption.md §1)
and verifies every approval's signature (§7.4). It is stored once: no
endpoint sets or replaces it. A value that is not 32 bytes of base64url is
`400`, a request without it `422`.

### 7.1 Device self-revocation

```http
POST /api/xenon/v1/devices/self/revoke
Authorization: Bearer <deviceAccessToken>
```

A device revokes itself; the extension's "Disconnect" calls this before
wiping its local state, so the device doesn't stay on the account holding back
compaction and counting toward the device cap. The response is `204 No
Content`. In one transaction the server revokes the `devices` row and every
credential of the device; it then updates the revocation cache, closes the
device's WebSocket and records a `device_self_revoked` audit event. From then
on the device's access token and refresh token are rejected (`401`), so a
repeated call is `401` as well. Authenticating with a web session instead of
the device's bearer token is `401`: a session revokes a device by id with
`POST /api/xenon/v1/devices/{id}/revoke`. (The static path `/devices/self/revoke`
takes precedence over `/devices/{id}/revoke`, so `self` is never parsed as an
id.)

### 7.2 Registration switch

When the operator sets `ALLOW_REGISTRATION=false`, `POST /api/xenon/v1/auth/register`
answers `403` after rate limiting and before any validation or hashing:

```json
{ "error": "registration_disabled", "message": "registration is disabled on this server" }
```

`GET /api/xenon/v1/version` reports the setting (§13). Login, device registration
and everything else are unaffected.

### 7.3 Account deletion

```http
DELETE /api/xenon/v1/auth/account
Cookie: xenonsync_session=...; xenonsync_csrf=...
X-CSRF-Token: <xenonsync_csrf value>
Content-Type: application/json

{ "authKey": "<current authKey, base64url>" }
```

Permanently deletes the signed-in account and everything under it. Requires
a web session with a matching CSRF token **and** the account's current
`authKey` (derived client-side as in §7 step 3), so a stolen session cookie is
not enough. Responses:

| Status | Meaning |
|--------|---------|
| `204`  | Deleted. Both cookies are cleared in the response. |
| `400`  | `authKey` is not 32 bytes of base64url (for instance a raw password sent by mistake). |
| `401`  | Not signed in, or the `authKey` is wrong (audited as `account_delete_failed`; nothing is deleted). |
| `403`  | Missing or mismatched CSRF token. |
| `429`  | Too many attempts (5 per minute per account). |

All of the account's devices, credentials, operations, snapshots, objects,
tombstones, settings and sessions are deleted, and the account's session and
device tokens stop working immediately; WebSocket connections are closed. The
`account_deleted` audit event is kept with its user reference nulled.

The operator can delete an account without its password from the server's
command line (`xenon-sync-server delete-account <email>`, docs/encryption.md
§9.3), for an owner who lost both the password and the recovery code.

### 7.4 Login with device

A dashboard or a new extension signs in without the password, approved by an
extension that is already connected to the account (docs/encryption.md §9.2).

```http
POST /api/xenon/v1/auth/requests
Content-Type: application/json

{ "email": "...", "kind": "web" | "device" | "reset", "publicKey": "<raw P-256 point, base64url>",
  "deviceName": "<kind = device only>" }
```

`200` with `{ id, secret, expiresAt }`. `id` is a server-generated UUIDv7, and a
request expires 15 minutes after the time in its `id` (`expiresAt`). An
unknown email gets the same response, with an `id` of the same kind and nothing
stored. `publicKey` must be
an uncompressed P-256 point (65 bytes starting `0x04`); `deviceName` is
required for `device` and follows the device-name rules. `400` on either,
`429` past 10 per minute per IP or 3 per 10 minutes per email. The server
pushes `{"type":"auth_request"}` to the account's WebSockets (§12).

```http
GET /api/xenon/v1/devices/auth-requests
Authorization: Bearer <deviceAccessToken>
```

The account's unanswered, unexpired requests:
`[{ id, kind, publicKey, deviceName, requestIp, userAgent, createdAt, expiresAt, approvals }]`.
`approvals` is how many devices have approved so far; it matters only for
`reset` (§7.4.1). A `reset` request this device already approved is left out.

```http
POST /api/xenon/v1/devices/auth-requests/{id}/respond
Authorization: Bearer <deviceAccessToken>
Content-Type: application/json

{ "approve": true, "approvalSignature": "<Ed25519, base64url, 64 bytes>",
  "encryptedAccountKey": "...", "approverPublicKey": "..." }
```

Every approval (`device`, `web` and both of a `reset`) requires
`approvalSignature`: the signature, by the account's approval key, of the
UTF-8 bytes of `"xenonsync-approval-v1\n" + id + "\n" + kind + "\n" + publicKey`,
where `publicKey` is the request's as listed above (docs/encryption.md §9.2).
The server rebuilds the message from the request it stores. A missing or
invalid signature, and any approval on an account without an approval key,
is `403`, audited as `auth_request_approval_rejected`, and leaves the
request pending; like every answer it counts toward the limit of 60 per
minute per device. A denial (`"approve": false`) needs no signature.
Approving a `device` request requires both key fields; a `web` approval and
any denial must leave them out (`400` otherwise). `404` once the request is
answered, expired, or belongs to another account. Every answer also pushes
`{"type":"auth_request"}`, so the account's other extensions drop it.

```http
POST /api/xenon/v1/auth/requests/{id}/poll
Content-Type: application/json

{ "secret": "...", "browser": "...", "extensionVersion": "..." }
```

`{ "status": "pending" | "denied" | "expired" }`. An unknown id or a wrong
secret is answered from the id alone, like a request nobody answers: `pending`
until 15 minutes after the time in the id, then `expired`. An id that is not a
UUIDv7 reads `expired`. Polling therefore cannot tell whether an email has an
account. An approval is handed out once (afterwards `expired`):

- `web`: sets the session and CSRF cookies and returns the login response
  (`user`, `csrfToken`, ...) with `"status": "approved"`.
- `device`: registers the device under the requested name (the optional
  `browser`/`browserVersion`/`platform`/`extensionVersion` fill in its row)
  and returns `{ status, deviceId, accessToken, refreshToken,
  accessTokenExpiresAt, apiVersion, protocolVersion,
  minimumSupportedProtocolVersion, encryptedAccountKey, approverPublicKey,
  accountKeyVersion }`. At the device cap this is `409 device_limit_reached`
  and the approval stays collectable until the request expires.

`429` past 120 polls per minute per IP.

#### 7.4.1 Two-device password reset

`kind: "reset"` (docs/encryption.md §9.4) takes no `deviceName`. Two different
connected devices must approve through the same `respond` route:

- the first approval is `{ "approve": true, "approvalSignature": "..." }` with
  no key fields (`400` otherwise); the request stays `pending`;
  `200 { ok, approvals: 1 }`;
- the second, from a different device, must carry `approvalSignature`,
  `encryptedAccountKey` and `approverPublicKey`; the request becomes
  `approved`; `200 { ok, approvals: 2 }`;
- the same device approving again is `409 already_approved`;
- a second device that does not count together with the first is
  `409 approvers_not_independent`, and the request stays `pending`. Two
  devices count when both are active and either their enrolment roots differ
  or both were created at least 7 days before the request
  (docs/encryption.md §9.4);
- a denial from any device denies the request.

Polling a `reset` request returns, once approved, `{ status: "approved",
encryptedAccountKey, approverPublicKey }` **without consuming it**.

```http
POST /api/xenon/v1/auth/requests/{id}/reset
{ "secret": "...", "newAuthKey": "...", "newKdfSalt": "...", "newKdfParams": {...},
  "newWrappedAk": "...", "newRecoveryAuthKey": "...", "newRecoveryWrappedAk": "..." }
```

`204` after consuming the request and, in one transaction, swapping in the
new password and recovery code (left unconfirmed) and revoking every web
session. `401` for an unknown id, a wrong secret, or a request that is not
approved, is consumed or expired, or lacks two approving devices that
still count together. `400` for malformed fields; `429` past 5 per minute per IP.

### 7.5 Password recovery

Resetting a forgotten password with the recovery code (docs/encryption.md
§9.1). Both steps are unauthenticated and limited to 10 per minute per IP
and per email.

```http
POST /api/xenon/v1/auth/recover/prepare
{ "email": "...", "recoveryAuthKey": "<base64url, 32 bytes>" }
```

`200 { recoveryWrappedAk }`; `401` for an unknown email or a wrong code alike.

```http
POST /api/xenon/v1/auth/recover/complete
{ "email": "...", "recoveryAuthKey": "...", "newAuthKey": "...", "newKdfSalt": "...",
  "newKdfParams": {...}, "newWrappedAk": "...", "newRecoveryAuthKey": "...",
  "newRecoveryWrappedAk": "..." }
```

`204` after swapping in the new password and the new recovery code and
revoking every web session; `401` for a wrong or already-used code. Device
credentials are unaffected.

```http
PATCH /api/xenon/v1/auth/recovery-code
Cookie + X-CSRF-Token, as in §7.3
{ "currentAuthKey": "...", "recoveryAuthKey": "...", "recoveryWrappedAk": "..." }
```

Replaces the recovery code from a signed-in dashboard; `401` for a wrong
`currentAuthKey`, `429` past 5 per minute per account.

```http
POST /api/xenon/v1/auth/recovery-code/confirm
Cookie + X-CSRF-Token, as in §7.3
{ "recoveryAuthKey": "<base64url, 32 bytes>" }
```

Records that the user holds the current recovery code: `200 { ok }` when the
key matches the stored hash (compared in constant time), `401` when it does
not (including a stale code), `429` past 10 per minute per account. `GET
/auth/me` returns `recoveryCodeConfirmed`; every route that replaces the code
leaves it false.

---

## 8. Conflict Resolution

### 8.1 Universal ordering

Every operation has a logical version key used only to pick a deterministic
winner when two operations conflict on the same field of the same object:

```text
(lamportTimestamp, deviceId, operationId)
```

Compared lexicographically in that order. Higher wins. `deviceId` and
`operationId` are pure tie-breakers with no semantic meaning; they exist only
to force a total order when Lamport timestamps tie. Wall-clock `createdAt` is
never consulted.

### 8.2 Bookmarks / bookmark folders

Fields: `title`, `url`, `parent` (objectId of parent folder), `position`
(fractional-index string, see below).

- Different fields changed concurrently on the same object: merge — take
  each field's own most-recent (by §8.1) value independently.
- Same field changed concurrently: the §8.1 winner's value applies.
- Concurrent `move` (parent/position change): treated as a single compound
  field for §8.1 purposes (both `parent` and `position` change together);
  the winning move's `(parent, position)` pair applies atomically so a
  bookmark never ends up with a parent from one operation and a position
  from another.
- `delete` vs `update`: if the delete's `lamportTimestamp` is strictly
  greater than the update's, delete wins unconditionally (causally-aware
  delete). If concurrent (delete does not causally follow the update by
  Lamport time), apply §8.1 ordering between the delete and the update as
  a whole — if delete wins, the object becomes a tombstone; if update wins,
  the update applies and the delete is retained as a pending tombstone
  candidate that a client may re-issue as an explicit `restore` if a human
  decides so (never silently dropped, per invariant §8.6).
- `delete` vs `move`: delete always wins.
- `restore` is a new, explicit operation type that recreates a live object
  from a retained tombstone, with a fresh `payload` snapshot. It does not
  erase the tombstone's history; it is layered on top the same way any
  other operation is.
- Position uses fractional indexing (string keys, e.g. `"a0"`, `"a1"`,
  midpoint-generated as `"a0V"`) so concurrent inserts at the same location
  never require renumbering siblings.
- Bookmarks and folders are applied to the browser as **one sequence in cursor
  order**, never per object type. Deleting a folder is one operation for the
  folder and takes the nodes in it along, so a later `restore` of a bookmark in
  it must be applied after that delete, or the bookmark is lost here while it is
  live in the account.
- Until a newly connected device's first import has linked its own bookmarks to
  the account's, a downloaded operation on an object without a node here is only
  recorded in field state, whatever started the sync. The import then makes what
  the recorded state holds in the end, taking over a node with the same folder,
  title and URL. A page still arriving when the device is disconnected is
  dropped: nothing of it reaches the browser, or whichever account it connects
  to next.
- A page can be applied again after the browser refused a change, or the
  extension was stopped, in the middle of it. Another device's operation that is
  already the recorded winner of a field then takes effect again, and a `create`
  or `restore` of an object that is live but has no node here makes it from its
  recorded fields. Otherwise what was recorded and not yet applied would stay
  missing here.
- A root folder that only one browser has, such as Opera's Trash, Speed Dials
  and Pinboard, stays out of sync with everything in it. Moving a synced node
  into one is a `delete`, since Opera deletes by moving to its Trash. Moving a
  node out of one into a synced folder is a `create`.

### 8.3 History

History visits are immutable events, not mutable objects.

- `objectId` for a `historyVisit` is derived deterministically as
  `UUIDv5(namespace=HISTORY, url + visitedAt + deviceId)` so that identical
  visit events created independently (e.g. re-derived after a local rebuild)
  produce the same `objectId` and are naturally deduplicated by the
  idempotency rule in §5 and by `UNIQUE(object_id)` tombstone/materialized
  views.
- Concurrent visits from different devices are never "conflicting" — both
  are retained; history is a set/log, not a single mutable record.
- A visit event is never overwritten by another visit event.
- Retention/compaction (aggregating old visit events, §11) is a storage
  optimization and explicitly not a conflict; it must never remove events
  inside the user's configured retention window.

#### 8.3.1 Chunked history import (`bulkImport`)

First login sends old history as one or more `bulkImport` ops, one per
chunk, each uploaded as soon as it is ready. Chunking keeps the service
worker's memory bounded on profiles with millions of visits. Visits made
after that are captured one by one (`onVisited`).

- Enumeration is scoped to a **fixed window `[cutoffMs, endMs)`**, both
  ends chosen once per import and persisted (not recomputed on retry):
  `endMs` exists specifically so a visit made *during* the import (already
  covered by live capture, which registers before the import runs) is never
  also swept up by the bulk enumeration and uploaded twice.
- `operationId = UUIDv5(namespace=HISTORY_BULK, deviceId + "bulkImport" +
  cutoffMs + chunkIndex)`; `objectId` is derived deterministically from the
  same seed. A fresh random ID would ship a duplicate chunk on relogin or a
  mid-import retry that dedup never catches; deterministic derivation makes
  a retry re-mint the same ID per chunk → server duplicate, zero new bytes.
  `chunkIndex` distinguishes the (potentially many) chunks one import splits
  into. Cutoff sensitivity is intentional: a genuinely different scope is a
  genuinely different import.
- Resume after a service-worker kill is **skip-by-count**, not
  page-granularity: enumeration over a fixed window with a correct paging
  cursor is deterministic (the same visit stream, in the same order, on
  every run), so a resumed run re-enumerates from the very start of the
  window and simply skips the visits already covered by chunks a prior run
  durably uploaded, rather than needing to remember *where* in the page
  sequence it left off. The device record tracks only two numbers for
  this — chunks durably accepted-or-duplicated, and how many visits (in
  stream order) those chunks cover — updated only after a chunk's upload has
  actually returned, never before.
- Older history: the window is fixed at the first import, so widening
  retention later imports nothing by itself. After a saved change that
  reaches further back, the popup offers "Sync older history" once; it
  imports `[new cutoff, previous cutoff)` as another bulk import (its own
  scope and checkpoint, chunk ids keyed by the lower cutoff), so no visit is
  sent twice, then lowers the stored cutoff. It runs only after the initial
  import completes and resumes after a worker restart.
- Permanent dedup: `historyVisit` is origination-only (no non-origination
  op ever depends on its `sync_objects` row the way bookmark/tab's
  update/delete do), so the server ordinarily never writes one for it — but
  `bulkImport` is the one exception, specifically so retrying an
  already-accepted chunk after `sync::compaction` has pruned its
  `sync_operations` row still reads as `duplicate` instead of landing as a
  new accepted row (see §5's idempotency note).
- Stored op payload: `{ v: 1, bulkVersion, codec?, visitCount:
  <plaintext int>, segments: [<envelope>, …] }` — N standard
  `docs/encryption.md` §6 envelopes inside one op, same SDEK, same
  `xchacha20poly1305`, no new cryptography. (The container's own `v` is a
  layout version, not an envelope version; each segment carries its own
  envelope `v`, currently `2`.) Two `bulkVersion`s coexist on
  the wire (`docs/encryption.md` §6.1); v1 data is never rewritten to v2:
  - `bulkVersion: 1` — per-segment plaintext `{ v: 1, visits: [{url, title,
    visitedAt}, …] }`.
  - `bulkVersion: 2` — per-segment plaintext grouped by URL, `{ v: 2,
    groups: [{u, t, v: [epochMs, …]}, …] }`, optionally deflate-raw
    compressed before encryption (`codec: "deflate-raw"`, feature-detected
    client-side; absent means uncompressed) — see `docs/encryption.md` §6.1
    and §6.2 for the format and the compression security trade-off.
  ~10k visits per segment either way. The server stores the payload
  opaquely and can never split, count, or retention-filter inside it; it
  only reads the plaintext `visitCount`.
- Segmentation helps the uploader only (bounds producer memory by
  encrypting/streaming one segment at a time instead of holding per-visit
  hashes/ciphertexts for the whole import). A peer reads every segment, one
  at a time, so its memory is bounded by one segment (~10k visits), not by
  the size of the import.
- Peers replay remote visits into the device's real browser history so they
  appear in `chrome://history` and address-bar suggestions, using
  `chrome.history.addUrl`. That call stamps "visited now" with no title (a
  hard platform limit: there is no way to set a historical timestamp or
  title), so a replayed visit is dated when it was synced and untitled until
  the page is next opened. A peer keeps nothing else of a remote history
  visit: the browser's own history is the store, so `remote_objects` holds no
  `historyVisit` rows.
- Replay is a local side effect only and must never produce an operation.
  The browser fires `onVisited` for a replayed visit asynchronously; if it
  were captured as a new local visit it would be uploaded and replayed back
  and forth between devices. Two independent guards prevent that:
  - The browser stamps an `addUrl` visit at the moment of the call and the
    event carries that time as `lastVisitTime`, so the capture listener
    recognises an echo by its visit time falling inside the window of the call
    that caused it (compared in canonical URL form, one event per window). It
    never goes by how soon the event arrives: under a large replay the
    browser's events can trail the calls by far more than any fixed timeout.
    A later visit by the user to the same URL has a different
    time, so it is never mistaken for an echo. A failed `addUrl` removes its
    window, and windows whose event never came are dropped after 30 minutes.
    If the worker restarts mid-replay, the windows of the calls already made
    are lost and their events are captured; the skip-if-present guard below
    bounds that.
  - A URL that already has any visit in the browser is not added. This also
    keeps a re-applied snapshot from adding duplicate visits, and bounds a
    leaked echo to one bounce between devices instead of a loop.
- What is replayed: one `addUrl` per distinct `http`/`https` URL, oldest
  synced visit first (so the newest ends up most recent), and only while
  History sync is enabled. There is no cap: every visit of every bulk
  import is read, reduced to its URL's newest time, and every distinct URL
  is replayed. The work is paced like the import itself (a CPU duty-cycle
  target, with a keep-alive for the service worker), so a very large profile
  takes a while. It is resumable: an interrupted apply is re-run, and the
  skip-if-present guard makes the second run continue where the first
  stopped. If the device has not yet fixed `historyBulkEndMs`, it is fixed
  before the first replay, so this device's own bulk import (which stops at
  that boundary) never uploads a replayed visit as the user's own history.
- Re-apply is idempotent: a URL added by an earlier apply already has a
  visit, so it is skipped.
- Idempotency is per-`operationId`, ordering per `deviceSequence` (§4.1,
  §5): one bulk op consumes one sequence number and retries atomically.
- Retention scoping by visit time is done by the client when it collects
  visits (the server sees one `created_at = now` for the whole op).
- Size: a bulk op can be up to 96 MB (§10.2). It is carried in snapshots,
  whose decompressed size is capped at 256 MB, and counts as one op against
  `/changes` page limits, so one response can carry up to 96 MB. Each peer
  downloads it once.

#### 8.3.2 Hourly visit-count buckets (`visitHours`)

`created_at`-based retention (§8.3.1's "the server sees one `created_at =
now`") means a one-time bulk import counts in full for the whole retention
window measured from *upload* time, then drops out all at once — never
matching the browser's own rolling window measured from *visit* time. Since
payloads are end-to-end encrypted, the server has no way to see real visit
times unless the client sends them separately — so it does, in plaintext,
as counts only (never URLs or titles):

- `historyVisit` upload operations must carry a `visitHours` field: a JSON object
  mapping an hour-aligned UTC RFC3339 timestamp string to a positive integer
  count, e.g. `{"2026-09-23T09:00:00.000Z": 12}`. Other ops must not
  carry it; every key must be aligned to the hour (minute/second/
  nanosecond zero) and no more than a day in the future; every value must be
  `>= 1`; at most 100,000 entries per op.
- A `visit` op's `visitHours` must have exactly one entry with value 1 (a
  live visit is always exactly one visit in exactly one hour). A
  `bulkImport` chunk's entries must sum to exactly its `visitCount`.
  Violating either is rejected (`visit_hours_mismatch` /
  `invalid_visit_hours` / `missing_visit_hours` / `unexpected_visit_hours`), never silently
  truncated or ignored.
- The server aggregates accepted ops' buckets into a dedicated
  `history_visit_hours` table (`user_id, hour, visits`), independent of
  `sync_operations`/compaction's retention-by-upload-time pruning — a bucket
  survives its originating operation being compacted away. `/stats` sums
  buckets at or after the account's retention cutoff, so the displayed count
  follows real visit time, not upload time. Bucket precision is one hour: a
  visit right at the edge of the retention window may count for up to an
  hour longer or shorter than the exact cutoff — an accepted trade-off, not
  a bug.
- A URL whose *only* visits are hidden redirect hops is not enumerable
  through `chrome.history`'s extension API at all (a Chromium platform
  limit, not a bug in this protocol) and so can never contribute to either
  the bulk import or these buckets.

### 8.4 Tabs and windows

Tabs and windows are **device-scoped session objects**: each open tab/window
"belongs" to the device that created it, and its `objectId` travels with it
so other devices can *display* it (read-only, "tabs from other devices")
without ever treating a remote tab as authoritative over local session
state.

- A tab created independently on two devices produces two distinct
  `objectId`s — never merged into one.
- Field-level concurrent updates to the same synchronized tab (e.g. `title`,
  `url`, `pinned`, `index`, `active`) use §8.1 per field, same as bookmarks.
- `close` creates a tombstone for that tab's `objectId`.
- `close` vs `update` concurrently: close always wins.
- A remote tab/window operation is never applied by locally calling
  `chrome.tabs.*` mutators against the receiving device's real browser
  session unless the user has explicitly enabled "Restore remote tabs" —
  otherwise it is purely materialized in local sync state for display in
  the "tabs from other devices" UI. This is
  the mechanism that guarantees a remote tab can never destroy an unrelated
  local tab/window.
- Windows follow the same device-scoped model; window identity is stable
  only within the sync model (i.e. across restarts of the *same* device's
  browser, via the local `object_mappings` table), not as a claim about
  OS-level window identity.
- Empty windows (all tabs closed/tombstoned) may be garbage-collected
  locally and a `close` operation emitted for the window itself.

### 8.5 Tab groups

Follow the mutable-object rules of §8.2 (fields: `title`, `color`,
`collapsed`), with membership reconciled via each tab's `groupId` field
(itself subject to §8.1 per-tab). Concurrent `delete` of a group wins over
concurrent `update`. If the browser does not expose `chrome.tabGroups`, the
feature is disabled entirely via feature detection (§14) — no partial
emulation. The same goes for Opera, which has that interface but ends a group
with one tab, so it cannot hold a group whose tabs arrive one at a time.

### 8.6 Extension metadata / storage

- Extension installation/uninstallation is never triggered remotely.
- `enabled`/`disabled` state changed concurrently: §8.1 winner applies.
- `version` is informational only; a client never downgrades a locally
  installed extension based on synced version metadata.
- An extension recorded as present on one device but absent on another is
  simply recorded as `unavailable` on the device that lacks it — never
  auto-installed.
- Extension storage keys merge independently (each key is its own
  conflict domain); same-key concurrent writes use §8.1; deletion is a
  tombstone per key.
- Storage sync for a given extension is opt-in (allowlist), defaulting to
  excluded for known-sensitive categories (password managers,
  authentication/security tools, payment extensions).

### 8.7 Conflict invariant

No synchronization operation may silently destroy unrelated user data. If
automatic reconciliation cannot safely determine the intended result, both
candidate states are retained (as tombstone + live object, or as a recorded
`conflicts` entry) and surfaced to the user rather than one being discarded
silently.

---

## 9. Tombstones

Deletion of any synchronized object produces a tombstone rather than an
immediate disappearance from the log:

```json
{ "objectId": "bookmark-uuid", "objectType": "bookmark", "deleted": true }
```

Lifecycle:

```text
object exists -> delete operation -> tombstone created
  -> all required active devices acknowledge past the tombstone's cursor
  -> retention period elapses
  -> tombstone eligible for compaction
```

A device that reconnects after being offline longer than the retained
operation/tombstone history is no longer eligible for incremental
synchronization and must perform full snapshot reconciliation (§11).
Revoked devices are excluded from the "required active devices" set and
never block compaction indefinitely.

---

## 10. Sync HTTP API

The sync routes take a device access token. A web session cookie reaches
only `GET /sync/snapshot` (§10.3), `GET /sync/stats` and `GET`/`PATCH
/sync/settings`; the `PATCH` also needs the CSRF token (`docs/security.md`
§2). `/sync/changes` and `/sync/operations` accept a device only.

### 10.1 Download (cursor-based)

```http
GET /api/xenon/v1/sync/changes?cursor=1841&limit=500
Authorization: Bearer <deviceAccessToken>
```

```json
{
  "operations": [ /* Operation[] with serverCursor set */ ],
  "nextCursor": 1847,
  "hasMore": false
}
```

- Returns operations strictly after `cursor`, for the authenticated user,
  ordered by `server_cursor` ascending, up to `limit` (server-enforced max).
- `nextCursor` is the highest `server_cursor` included in this response (or
  the input `cursor` unchanged if the response is empty).
- If `cursor` is older than the retained history's floor, the server
  responds `409 Conflict` with `{ "error": "cursor_too_old", "snapshotUrl": "/api/xenon/v1/sync/snapshot" }`
  instead of `200`, signaling the client must fall back to snapshot resync
  (§11).
- If `cursor` is higher than the account's real allocator ceiling (the
  highest `server_cursor` ever issued for this user — this can happen after
  the account's history is restored from an older backup while a device
  still holds a newer pre-restore cursor), the server responds `409
  Conflict` with `{ "error": "cursor_invalid", "snapshotUrl":
  "/api/xenon/v1/sync/snapshot" }` instead of silently returning an empty page,
  signaling the client must fall back to snapshot resync (§11).

After a SQLite restore, the server assigns each restored account a fresh
opaque `cursorGeneration` and clears old device acknowledgements. The
snapshot (§10.3) supplies the generation. Persist it atomically with the
cursor only after applying the whole snapshot. Send it as the optional
`cursorGeneration` query parameter on each subsequent changes request.
If the snapshot omits it, clear any saved generation and omit the parameter.
A missing or mismatched generation on a restored account returns
`409 cursor_invalid` even if the numeric cursor has been reissued.
The generation identifies a history and grants no access.

The extension retries either cursor conflict from the returned snapshot
cursor, taking at most one snapshot per download cycle. SQLite never
advances an acknowledgement on a generation mismatch or a cursor above
its allocator.

### 10.2 Upload

```http
POST /api/xenon/v1/sync/operations
Authorization: Bearer <deviceAccessToken>
Content-Type: application/json

{ "operations": [ { "operationId": "...", "deviceSequence": 1842, "lamportTimestamp": 5031,
  "objectType": "bookmark", "objectId": "...", "operationType": "update",
  "encryptionVersion": 1, "payload": {} } ] }
```

```json
{
  "accepted": ["operation-uuid-1"],
  "duplicate": ["operation-uuid-2"],
  "rejected": [ { "operationId": "operation-uuid-3", "reason": "sequence_out_of_order" } ],
  "serverCursor": 1850
}
```

Per-operation outcomes are always reported (never all-or-nothing for the
batch, except that authentication/schema-level failures reject the whole
request with 4xx before per-operation processing). Validation performed by
the server, in order, per operation:

1. Authentication (device credential valid, not revoked/expired).
2. Device ownership (`deviceId` from the operation body, if present, must
   equal the authenticated device's ID or is ignored entirely and
   overwritten from the credential — client-provided `deviceId` is never
   trusted).
3. Idempotency check by `operationId` (§5). Immediately after this step,
   and before step 4, a `historyVisit`/`bulkImport` op is additionally
   checked against `sync_objects` by `objectId` (§5, §8.3.1) — this is what
   catches a retry of an already-accepted chunk even after both its
   `sync_operations` row is pruned and it reserves a brand new
   `deviceSequence`, which step 4 alone could not.
4. `deviceSequence` validity: must be `> ` last accepted sequence for this
   device (gaps allowed; backward/duplicate is reported `duplicate`, or
   rejected `sequence_out_of_order`, per below).
   **Operations within a single batch must already be sorted ascending by
   `deviceSequence`** — the server validates the batch in array order and
   never reorders it. An op whose `deviceSequence` was already durably
   accepted in a *prior* batch (a true replay — including a retry of an op
   whose original `sync_operations` row has since been deleted by
   compaction, where step 3's `operationId` lookup can no longer see it) is
   reported `duplicate`, the same as an idempotent replay caught in step 3:
   from the client's perspective both mean "already accepted, safe to treat
   as success," and the server cannot always tell them apart once the
   original row is gone. An op is rejected `sequence_out_of_order` when its
   `deviceSequence` is merely lower than or equal to an *earlier op in this
   same batch* (the batch itself wasn't sorted) — that's a genuine client
   ordering bug, not a replay of anything durably accepted. Every op after
   the first inversion in an unsorted batch is lost to one of these two
   outcomes, so clients must sort `operations` by `deviceSequence` before
   uploading.
5. Schema validation (object type/operation type/payload shape/size limits).
   Per-op payload cap is 256KB, with one exception:
   `historyVisit`/`bulkImport` allows up to 96MB
   (`MAX_BULK_HISTORY_PAYLOAD_BYTES`, sized for a large profile with
   unlimited history retention). `bulkImport` requires `1 <= visitCount <= 1,000,000`
   (`MAX_VISIT_COUNT_PER_OP`; rejected as `bulk_import_missing_count` below
   1, `visit_count_too_large` above the ceiling); any non-bulk op carrying
   `visitCount` is rejected. One accepted bulk op advances the cursor by
   one, like any other op. A payload number whose exponent is beyond ±9
   (`1e10`, `1E-10`) is rejected `payload_exponent_too_large`: PostgreSQL
   stores it written out, at a size quota and paging never charged. Clients
   never send one, since envelopes hold strings and small integers. The
   hosted backend checks envelope shape instead and never sees such a number.
   A payload PostgreSQL's `jsonb` cannot hold is rejected
   `payload_unsupported_json` on either database, so both accept the same
   payloads: a `\u0000` escape, a `\uD800`–`\uDFFF` escape not in a valid
   surrogate pair, a number with more than 131,072 digits before its decimal
   point or more than 16,383 after it (counted once its exponent applies),
   or arrays and objects nested more than 512 deep.
6. Protocol version compatibility (§13).
7. Object authorization: the referenced `objectId` must belong to the
   authenticated user (via prior operations or a fresh `create`).
   `historyVisit` (including `bulkImport`) is always an origination, so
   this passes for any fresh bulk `objectId`.

8. On the custom Rust server, an account already at its storage cap rejects
   new operations with `storage_quota_exceeded`. The server serializes
   batches per account before reading usage. A batch admitted below the cap
   can cross it. A concurrent batch then sees the committed charge.
   Usage (`storageBytes` in `GET /sync/stats`) counts the payload bytes of
   the operations still in the log, as each upload charged them, plus the
   uncompressed JSON size of the account's snapshot. Each compaction that
   writes a snapshot sets usage to that sum, and pruning then subtracts the
   operations it deletes. Compacting rewrites of one object frees space;
   compacting distinct objects does not.

The server checks that the device is still active and commits accepted
operations, their fresh cursors, sequence changes, tombstones and usage in
one transaction. A rollback emits no change hint. After a lost response,
replaying a committed operation returns `duplicate` even at quota, without
another charge, cursor or hint.

### 10.3 Snapshot

```http
GET /api/xenon/v1/sync/snapshot
Authorization: Bearer <deviceAccessToken>
```

A web session cookie is accepted instead of the bearer token (read-only:
`/sync/changes` and `/sync/operations` still require a device). The
dashboard's Vault page uses this, and it neither registers a device nor
updates any `last_seen_at`.

```json
{
  "snapshotCursor": 9000,
  "encryptionVersion": 1,
  "objects": [ /* current-state records, opaque payload per object */ ]
}
```

Snapshot creation is atomic (a consistent point-in-time view keyed to one
`server_cursor`, `snapshotCursor`). Like `/changes`, it returns each payload
as JSON equal to the one uploaded (on PostgreSQL, a repeated key keeps only
its last value and `-0` reads back as `0`); the server parses one only to merge the
plaintext bookmark fields of §8.2, and when a payload of that object does
not parse (nested too deep, or a number outside a double's range), the
latest operation's payload applies whole. The server can't merge ciphertext, so for
an encrypted `bookmark`, `bookmarkFolder`, `tab`, `window` or `tabGroup` the
object's own fields are those of its latest operation, which after a partial
`update`, `move` or `activate` holds only some fields. Such an object also
carries `layers`: its earlier operations since its latest `create` or
`restore`, oldest first, each `{operationType, payload, lamportTimestamp,
deviceId, operationId}`, at most 8 per operation type besides that one. A
reader that needs the whole state decrypts each layer (its AAD uses the layer's
own `operationType`) and applies them in order, then the object's own payload,
each field coming from the last operation that set it. `layers` is absent when
empty, and from objects folded into a stored snapshot before it existed (their
earlier operations are gone). When an encrypted move is latest, compare
the tombstone against the last content layer. With no such layer in a
legacy snapshot, retain the stored ordering key. A new move alone cannot
recreate a bookmark without a base. Readers that don't know it ignore it. After downloading and applying a
snapshot, the client resumes incremental sync via §10.1 from
`cursor=snapshotCursor` and the optional `cursorGeneration` string returned
alongside `snapshotCursor`. See §10.1 for the restore contract.

A stored snapshot whose bytes are missing or fail their SHA-256 check
answers `500`. The server never builds a response from part of one, and
never substitutes an empty state.

---

## 11. Snapshot and Compaction Policy

A device is eligible for incremental sync (§10.1) while its last
acknowledged cursor is still covered by retained operations. Otherwise it
must snapshot-resync (§10.3):

```text
incremental sync unavailable -> request snapshot -> download encrypted
snapshot -> decrypt -> reconcile local state -> apply newer operations
-> new cursor
```

Operations may be compacted only when:

1. All required active (non-revoked) devices have acknowledged a cursor at
   or beyond the operation, AND
2. A snapshot exists that incorporates the operation's effect.

Custom compaction only applies tombstones through the acknowledgement
boundary. When an accepted bookmark edit still follows that boundary,
keep the encrypted base for the remaining merge. Live snapshot reads
and statistics resolve the entire log with current tombstones.

Tombstones additionally require the configured safety retention period to
have elapsed. Revoked devices never block compaction.

---

## 12. WebSocket Protocol

WebSocket is a low-latency push channel. Its sync frames are
**notification-only** and never carry sync payloads. The one other frame,
`tab_send` (§12.5), is an "open this link" message that is not sync data.

```json
{ "type": "changes_available", "cursor": 1847 }
```

On receipt, the client calls the normal download API (§10.1).

```json
{ "type": "auth_request" }
```

The account's login-with-device requests changed: one was created, or a
device answered one (§7.4). Extensions re-fetch
`GET /api/xenon/v1/devices/auth-requests`, and also check on every periodic sync.

```json
{ "type": "ruleset_changed" }
```

A ruleset this device is in changed, was deleted, or the device was added to or
removed from one (§17). Extensions re-fetch `GET /api/xenon/v1/rulesets/self`, and
also check on every periodic sync. Sent only to the affected devices. If the
WebSocket is unavailable while the user remains connected to Sync, the
client falls back to periodic polling of §10.1. A Sync disconnect stops
that polling too (§18.5). Authentication uses the device access token (query-string tokens
for long-lived secrets are disallowed; the token is sent as the first
WebSocket message after connect, or via a short-lived one-time ticket
fetched over HTTPS immediately before connecting).

### 12.5 Send tab to device

A device can send a link to another device of the same account, which opens
it at once, or when it next connects. Each device has an inbox: the server
keeps the encrypted link until its target acknowledges it, for at most 7
days, and at most 50 of them per device. A link is in no operation log,
snapshot or audit event. Revoking a device deletes
the links sent to it and by it.

The send leg is HTTP, not the WebSocket (the server closes a socket on any
client frame after authentication):

```text
POST /api/xenon/v1/devices/{targetDeviceId}/send-tab
Authorization: Bearer <device access token>
X-Protocol-Version: 1
```

```json
{ "id": "<uuid, client generated>", "envelope": { "v": 2, "keyVersion": 1, "alg": "xchacha20poly1305", "nonce": "…", "ciphertext": "…" } }
```

The route accepts a device token only, never a web session. The server
checks, in order: the rate limit (30 per minute per sending device, `429`);
that the target is not the sender (`400`); that the target is a non-revoked
device of the same account (`404`, the same answer for another account's device
and an unknown id); that the body is a JSON object with an `id` and an
`envelope` object of at most 8 KiB (`400`; a body far past that is `413`);
that the target has fewer than 50 other links waiting (`409 inbox_full`). It
then stores the link and pushes one frame to the target's open socket only:

```json
{ "type": "tab_send", "id": "<uuid>", "fromDeviceId": "<uuid>", "envelope": { … } }
```

`fromDeviceId` comes from the sender's token, never from the body. Sending an
`id` that still waits for that target again changes nothing. The response is
`200 { "delivered": true | false }`. `delivered` means the frame was queued
on the target's open socket. It does not mean the link was opened. `false`
means the link waits: the target has no active socket, its token expired or
its send queue is full.

A device that connects gets a `tab_send` frame for each link that waits for
it, oldest first, right after `connected`. A link comes again with every
connection until its device opened or dismissed it and says so:

```text
DELETE /api/xenon/v1/devices/self/sent-links/{id}
Authorization: Bearer <device access token>
X-Protocol-Version: 1
```

The answer is `204`, also for a link that is already gone, expired or was sent
to another device, so a client can repeat it. The server is not told whether
the link was opened or dismissed. A device can acknowledge 120 per minute.

The envelope's plaintext is `{ "url": string, "title"?: string, "sentAt": <ms> }`,
encrypted under the account's SDEK with its own AAD
(`docs/encryption.md` §6.4). A receiving extension must:

1. decrypt with the AAD naming the frame's `id`, `fromDeviceId` and its own
   device id, under the key `keyVersion` names, dropping the frame on any
   failure, including an envelope version it does not support;
2. drop it if the `id` was seen before, or `sentAt` is older than 7 days
   (a server replaying the ciphertext), and keep the seen ids across restarts;
3. open it only if the URL is `http:` or `https:`;
4. open at most 10 tabs per minute, whatever the senders do, and leave the
   rest in the inbox;
5. acknowledge every link it opened or dropped, and none it left for later.

A sender refuses every URL that is not `http:` or `https:`, and removes a user
name and password from the URL before it encrypts it.

`GET /api/xenon/v1/devices` adds `"online": true | false` to each device: whether it
has an open socket. A server without send tab omits it, and advertises
`"sendTab": true` in `/version` (§13); clients hide the feature without it.

---

## 13. Protocol Compatibility

Every client and server response advertises:

```text
apiVersion: "v1"
protocolVersion: 1
minimumSupportedProtocolVersion: 1
extensionVersion: "<semver>"
```

`GET /api/xenon/v1/version` (unauthenticated) returns:

```json
{
  "apiVersion": "v1",
  "protocolVersion": 1,
  "minimumSupportedProtocolVersion": 1,
  "registrationEnabled": true,
  "restorePoints": true,
  "backups": true,
  "sendTab": true,
  "rulesets": true
}
```

`registrationEnabled` is `false` when the operator has disabled registration
(§7.2). It was added without changing the protocol version: clients must
treat a missing value as `true`. `restorePoints` is `true` on a server that
has the bookmark restore points of §16; clients must treat a missing value as
`false` and hide the feature. `sendTab` is `true` on a server with the
sent links of §12.5; clients treat a missing value as `false` and hide it.
`backups` is `true` on a server with the read-only `GET /api/xenon/v1/backups` that
the dashboard's Backups page reads (docs/deployment.md, "Backups"); the
dashboard treats a missing value as `false`. It is not part of the sync
protocol. `rulesets` is `true` on a server with the selective-sync rulesets of
§17; clients treat a missing value as `false`: an extension then enforces no
rules, and the dashboard hides the page.

Rules:

- Minor protocol additions (new optional fields, new non-breaking operation
  types) are backward compatible; unknown optional fields are ignored by
  older clients.
- Unknown `operationType` values are stored (not discarded) but not applied
  by a client that doesn't understand them; the affected object enters a
  local `compatibility_pending` state, never a silent no-op. Old clients
  don't know `bulkImport` (§8.3.1): per this rule they store-but-don't-apply
  it, and miss that history until they are updated.
- Write endpoints require the `X-Protocol-Version` header; a request without
  a valid one is rejected like a too-old client.
- A client whose `protocolVersion` is below the server's
  `minimumSupportedProtocolVersion` is rejected on write endpoints with
  `426 Upgrade Required` and a machine-readable error; it may still read
  (download) so the user isn't locked out of seeing state while upgrading,
  but is blocked from producing new operations the server can't safely
  reason about.
- The server never sends a newer client operations it can't understand
  (not applicable today since the server is payload-opaque for encrypted
  operations, but structurally: the server itself never generates sync
  operations, only relays and stamps cursors).
- Encryption envelopes carry their own format version `v`
  (`docs/encryption.md` §6; currently `2`, frozen). A client must never
  skip, or mark as applied, an operation whose envelope version it does not
  understand: it stops the sync cycle with an "update the extension" error
  and retries once updated (`docs/encryption.md` §5). This is distinct from
  an operation it can understand but fails to authenticate, which is skipped.
  Servers can't tell the two apart (the payload is opaque to them), so they
  must never rewrite or drop an envelope on version grounds.
- Database migrations must not make previously-retained operations
  unreadable by any still-supported client's protocol version.

---

## 14. Feature Detection

Clients must use runtime feature detection, never hard assumptions about
Chromium API availability:

```ts
if (chrome.tabGroups) {
  // enable tab group synchronization
}
```

An unsupported API disables only the dependent feature; it never fails
synchronization as a whole.

---

## 15. Local State Machine (Extension)

```text
LOCAL_QUEUED -> UPLOAD_IN_FLIGHT -> ACCEPTED_BY_SERVER -> SERVER_DURABLE
  -> (local) ACKNOWLEDGED
  -> (remote) APPLIED_REMOTELY -> ACKNOWLEDGED -> CURSOR_ADVANCED
```

- A browser event is applied to local browser state immediately and
  independently of network status; sync never blocks normal browsing.
- Failed upload returns the operation to `LOCAL_QUEUED`, retried with the
  same `operationId`/`deviceSequence`.
- The operation is only removed from the local pending queue after durable
  server acceptance (§10.2 response contains it in `accepted` or
  `duplicate`).
- Remote application: validate -> decrypt -> apply -> persist resulting
  state -> persist new cursor, atomically, in that order. Cursor advances
  only after successful local application.
- Crash recovery: queued operations remain queued; in-flight operations are
  retried with the same ID; applied operations are deduplicated by
  `operationId`/`objectId` state; cursor advances only after durable local
  application — no transition depends on an in-memory-only flag.

---

## 16. Bookmark Restore Points

A restore point is a timestamped, full-tree snapshot of a user's bookmarks.
The extension builds it, compresses it and encrypts it; the server stores it as
an opaque blob and prunes it. Rolling back is done by the extension, as
ordinary operations (§16.4), so other devices converge the way they do for any
change. The dashboard lists, pins and deletes points but cannot restore one:
it has no account key (`docs/encryption.md` §8).

### 16.1 Point format

Plaintext (before compression and encryption):

```json
{
  "v": 1,
  "createdAt": "2026-11-04T10:00:00Z",
  "deviceId": "…",
  "kind": "manual",
  "nodes": [
    { "o": "<objectId>", "k": "f", "t": "Work", "p": "<parent objectId>", "x": "a0" },
    { "o": "<objectId>", "k": "b", "t": "Docs", "u": "https://…", "p": "<parent objectId>", "x": "a1" }
  ]
}
```

`k` is `b` (bookmark) or `f` (folder); `x` is the node's fractional position
(§8.2). Built-in roots are never listed, but `p` may be a root's fixed
objectId. Nodes are parents first, siblings in order. Nodes managed by browser
policy are left out, with everything under them. A point is never partial: if
a bookmark has no objectId yet (capture not flushed, initial import not
finished) the point is not made (`bookmarks_not_ready`), with one exception:
a `pre_import` point holds mapped bookmarks only, by design.

A client validates a point before using it: `v` is known, ids are UUIDs and
unique, every `p` is a root or an earlier node (so there are no cycles), `u`
is on bookmarks only. An unknown `v` or envelope version means "update the
extension"; a point that fails authentication is never applied.

Encoding: JSON, UTF-8, `deflate-raw` when the runtime has `CompressionStream`
(otherwise the point is stored uncompressed and `codec` is absent), then a
standard §6 envelope (`v: 2`) under the current SDEK. The AAD is
`["bookmarkRestorePoint", "<pointId>", "snapshot"]` (`docs/encryption.md`
§6.3). The `pointId` is a client-chosen UUIDv7, so the server cannot hand one
point's blob out as another.

### 16.2 HTTP API

All under `/api/xenon/v1/restore-points`. Writes need `X-Protocol-Version` (§13).

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| `POST` | `/` | device | Upload `{id, kind, bookmarkCount, encryptionVersion, codec?, envelope}`; returns the point's metadata |
| `GET` | `/` | device or session | `{points: [...]}`, newest first, with `deviceName` (`null` if the device was deleted) |
| `GET` | `/{id}` | device | Metadata plus `envelope`. A web session cannot download |
| `PATCH` | `/{id}` | device, or session + CSRF | `{pinned}` |
| `DELETE` | `/{id}` | device, or session + CSRF | Delete one point (`204`) |
| `POST` | `/{id}/applied` | device | `{mode: "merge"\|"exact"}` after a restore; sets `lastRestoredAt` (`204`). Other fields are ignored |

Metadata: `id`, `kind`, `bookmarkCount`, `encryptionVersion`, `codec`,
`sizeBytes`, `pinned`, `createdAt`, `lastRestoredAt`, `deviceId`, `deviceName`.

`kind` is one of `manual`, `scheduled`, `pre_restore`, `pre_import`,
`pre_resync`, `mass_delete`. Rules:

- The same `id` uploaded again returns the existing point (a retry).
- The `envelope` is stored as the exact JSON text sent and never parsed. It
  must be an object no larger than `RESTORE_POINT_MAX_BYTES` (capped at 2 GiB − 1)
  (`400 validation_error`); the route's own body limit refuses a larger body
  with `413` before it is parsed. `encryptionVersion` 0 is refused when
  encryption is required. `bookmarkCount` is at most 1,000,000.
- `scheduled` is refused with `409 restore_point_recent` if the account has a
  `scheduled` point newer than `RESTORE_POINT_SCHEDULED_MIN_INTERVAL_SECS`, so
  several devices make one daily point between them. Other kinds are never
  deduplicated.
- Every kind but `manual` is refused with `409 restore_points_disabled` while
  the account's `restorePointsAutomatic` setting is off.
- An upload that would exceed `RESTORE_POINT_MAX_PER_ACCOUNT` or
  `RESTORE_POINT_MAX_ACCOUNT_BYTES` evicts the oldest unpinned points first,
  automatic kinds before manual ones. If only pinned points remain the upload
  fails with `409 restore_point_limit` and nothing changes.
- Pinning past `RESTORE_POINT_MAX_PINNED` fails with
  `409 restore_point_pin_limit`.
- Another account's point is `404`, never `403`.
- No response names where an envelope is kept. A stored envelope is checked
  against its recorded length and SHA-256 on every read. One that is missing,
  short or altered answers `500` and none of it is returned. A point written
  before the digest was recorded is checked by length only.
- When the server keeps files outside its database, an upload reserves its
  bytes before staging them. A reservation counts against
  `RESTORE_POINT_MAX_ACCOUNT_BYTES` for up to one hour, until the point is
  published or the reservation expires, and it never evicts a stored point.
  An upload that does not fit beside the pending reservations fails with
  `409 upload_pending`. One whose reservation expired before it could
  publish fails with `409 upload_expired`. Neither is a verdict on the
  point, unlike `restore_point_limit`: keep it and retry with the same `id`.
- The device's grant is checked again in the transaction that stores the
  point. A device revoked while its upload was in transit gets `401` and
  stores nothing.

Restore points have their own byte budget: they never count against
`MAX_ACCOUNT_STORAGE_BYTES`, so a full budget cannot block sync.
`GET /sync/stats` reports `restorePointCount`, `restorePointBytes` and
`restorePointLimitBytes`; `GET`/`PATCH /sync/settings` carry
`restorePointsAutomatic` (default `true`).

Retention: housekeeping deletes unpinned points older than
`RESTORE_POINT_RETENTION_DAYS`, never an account's newest point. Pinned points
stay until deleted. Deleting an account deletes its points; deleting or
revoking a device keeps them.

### 16.3 Making points

| Kind | When |
|------|------|
| `manual` | The user asks (extension popup) |
| `scheduled` | Daily alarm; skipped while the tree equals the last point this device made (the hash never leaves the device) |
| `pre_restore` | Before every restore. Must upload, or the restore does not start |
| `pre_import` | First import, after the account's bookmarks arrived and before this browser's own are uploaded, if both have some. Undoes the import |
| `pre_resync` | Before a snapshot resync clears local state |
| `mass_delete` | A local capture flush, or a remote batch (built before it is applied), that removes 50 or more bookmarks, at most once per 10 minutes per device |

Points other than `pre_restore` go through a local outbox, so building one
never blocks sync or capture; an upload the server refuses for good
(`restore_point_recent`, `restore_points_disabled`, `restore_point_limit`,
`400`, `413`) is dropped, anything else is retried.

### 16.4 How a restore maps to operations

The extension plans a restore as the difference between the point and the
browser's bookmarks now, in `merge` mode (re-add and revert, never delete) or
`exact` mode (also remove bookmarks that are not in the point), for the whole
tree or one folder's subtree, a built-in folder's included. Per node of the point:

| State | Operation |
|-------|-----------|
| not in the browser | `restore` with `{title, url, parent, position}` |
| title or URL differs | `update` (changed fields only) |
| parent or position differs | `move` |
| in scope, not in the point (exact) | `delete`, topmost only: a deleted folder takes its contents with it |

Order: restores parents-first, then updates, moves, deletes, so a node the
point keeps is moved out of a folder that is about to be deleted. These are
ordinary operations with new Lamport values: they win over what a device has
seen, not over later edits elsewhere (§8.1). The extension applies them to its
own browser through the code that applies remote operations.

Two engine rules make a restore work:

- **Descendants of a deleted folder.** Removing a folder emits one `delete`
  (for the folder); its descendants stay live on the account. Both capture and
  remote apply therefore forget the local mappings of every descendant, and a
  remote `create`/`restore` never trusts a mapping whose browser node is gone:
  it creates the node. A one-time sweep removes such mappings that older
  versions left behind.
- **Unknown objects.** `restore` is not an origination operation (§6), so the
  server rejects it with `object_not_found` for an object it has no record of.
  The extension then sends the same object and payload again as a `create`
  with a new operation id, sequence and Lamport value. The server never knew
  the object, so there is no tombstone to clear.

A restore holds the sync slot while it runs, starts by syncing, and resumes
from a stored job if the worker is interrupted (a restore that fails with an
error is reported and its job discarded, not resumed); planning is idempotent, so a
resumed run emits only what is still missing.

---

## 17. Rulesets (Selective Sync)

The account owner creates **rulesets** in the web dashboard and assigns devices
to them. A ruleset is a named list of **rules**; each device enforces the
combined rules of every ruleset it is assigned to, on its own. Rulesets are
not sync operations: they are not in the operation log, are not part of
snapshots and compaction, and do not use the operation vocabulary of §6.

Rules, in the ruleset's encrypted plaintext (`docs/encryption.md` §6.5):

```ts
type Rule =
  | { id: string; kind: "excludeFolder"; folderId: string }  // bookmark objectId
  | { id: string; kind: "includeFolder"; folderId: string }
  | { id: string; kind: "blockDomain"; domain: string }      // host and its subdomains
  | { id: string; kind: "blockPattern"; pattern: string }    // regular expression
  | { id: string; kind: "blockLocal" };

interface RulesetPlaintext { v: 1; name: string; rules: Rule[] }
```

Limits: at most 500 rules, of which at most 20 `blockPattern` of at most 200
characters; a name of at most 100 characters; an envelope of at most 64 KiB
(the server's cap), which a ruleset of 500 folder rules fits with room to
spare. A client ignores rules of a `kind` it doesn't know.

### 17.1 Rulesets and assignments

- A ruleset has an id (chosen by the dashboard), a `revision` (starts at 1,
  bumped on every envelope write), `isDefault`, an `envelope` and the ids of its
  devices. Assignment is many-to-many: a ruleset has any number of devices and
  a device is in any number of rulesets.
- Every account has exactly one **Default** ruleset. It starts with
  `envelope: null`, meaning "no rules"; its first save writes an envelope. It
  cannot be deleted. It is created with the account, and every device is
  assigned to it when it registers (by either registration route); it can be
  unassigned like any other ruleset.
- Assignments of a revoked device are removed. Rulesets and assignments are
  removed with the account.
- An account may have at most 100 rulesets, the Default included.

### 17.2 HTTP API

Under `/api/xenon/v1/rulesets`. Dashboard routes need a web session; those that
change something also need the CSRF token (`docs/security.md` §2). A device
token is not accepted on them, and a session is not accepted on `/self`.

| Request | Who | What |
|---------|-----|------|
| `GET /` | session | `{ "rulesets": [{ id, revision, isDefault, envelope, deviceIds, createdAt, updatedAt }] }`, Default first. `deviceIds` lists active devices only. |
| `POST /` | session + CSRF | Body `{ id, envelope }`. Creates revision 1. `409 ruleset_exists` if the id is taken (by any account), `409 ruleset_limit_reached`. `201`. |
| `PUT /{id}` | session + CSRF | Header `If-Match: <revision>`, body `{ envelope }`. Replaces the envelope and bumps the revision, only if the stored revision is the one given; else `409 revision_conflict`. The envelope must have been encrypted as revision `If-Match + 1`. Returns the new row. |
| `DELETE /{id}` | session + CSRF | `409 default_ruleset_protected` for the Default. `204`. |
| `PUT /{id}/devices` | session + CSRF | Body `{ deviceIds }`: replaces the ruleset's device list with exactly these (at most 5000). Every id must be an active device of the account (`400` otherwise). Returns `{ deviceIds }`. Does not change the revision. |
| `GET /self` | device | `{ "rulesets": [{ id, revision, isDefault, envelope }] }`: the rulesets this device is in, Default first. Possibly empty. |

An envelope must be an object of the §6 shape (`v: 2`, `keyVersion`,
`alg: "xchacha20poly1305"`, `nonce`, `ciphertext`) and at most 64 KiB; the
server never reads the ciphertext. Dashboard writes are rate limited per account
(60 a minute), a device's `/self` per device (60 a minute). Each successful
write is audited (`ruleset_created`, `ruleset_updated`, `ruleset_assigned`,
`ruleset_deleted`) without contents. After a change the server sends
`{"type":"ruleset_changed"}` (§12) to the connected devices it affects: all of a
ruleset's devices after an edit or delete, the devices added or removed after an
assignment change.

### 17.3 Combining rulesets

A device's **effective rules** are the union of the rules of all its rulesets.

- A URL is blocked if **any** `blockDomain`, `blockPattern` or `blockLocal` rule
  matches it.
- A bookmark node syncs if (1) it is **not** at or under any `excludeFolder`
  folder (exclude always wins), **and** (2) either no ruleset has an
  `includeFolder` rule, or it is at or under at least one `includeFolder`
  folder.

Address matching, the same in the extension and in the dashboard's "test a URL"
box (both are tested against one set of vectors):

- Domain and local rules look at the host of an `http`, `https`, `ftp`, `ws` or
  `wss` address, lower case, without brackets or a trailing dot, an IDN as
  punycode. A `blockDomain` rule is stored as a bare host and blocks it and its
  subdomains on dot boundaries (`example.com` blocks `www.example.com`, not
  `notexample.com`). Ports and credentials are ignored. The dashboard accepts
  `https://www.Example.com/x`, `*.example.com` or `example.com:8080` and stores
  the host.
- `blockLocal` blocks `localhost`, `*.localhost`, `*.local`, `*.test`,
  `*.internal`, `127.0.0.0/8`, `::1` and the private IPv4 ranges `10/8`,
  `172.16/12` and `192.168/16`.
- `blockPattern` is a regular expression (case-insensitive, unanchored) tested
  against the first 2048 characters of the address as the browser reports it, so
  it also applies to addresses without a host. A pattern that does not compile
  matches nothing.
- Domain rules do **not** apply to open-tab sync.

### 17.4 What a device does with them

Fetching. A device fetches `GET /rulesets/self` at start-up, on every periodic
sync (at most once a minute) and on `ruleset_changed`. It decrypts each
ruleset with the AAD of §6.5 built from the `id` and `revision` the server
returned, so a ruleset swapped between ids, or an older revision served as
current, is rejected. It compares `(id, revision)` with what it has and only
decrypts what changed. Offline, it keeps the rulesets it last verified. A
ruleset that fails to decrypt keeps its last verified version (and is reported
in the popup); only a Default without an envelope is "no rules". A server
without `rulesets` in `/version` means no rules; a server that has it but cannot
be reached means the **first import waits**: after connecting, rulesets are
fetched before the first bookmark backfill and history bulk import, and the
import is delayed (retried on the next periodic sync and start) rather than run
unfiltered. The rules are kept encrypted on the device, like they were sent.

History. A visit to a blocked URL is not captured, not imported, and a visit
another device synced for a blocked URL is not replayed into this browser's
history. The bulk import does not read a blocked URL's visits. Its resume
checkpoint (`historyBulkUploadedChunks`/`Visits`, and the older-history
equivalent) is only valid under the rules it was taken under, so the device
keeps a hash of the effective rules next to it (`historyBulkRulesetHash`,
`historyOlderRulesetHash`); when the hash differs, the scope restarts from its
first chunk instead of skipping by count. Chunk ids of a scope under non-empty
rules include that hash, so the restarted chunks are not mistaken for
duplicates of the earlier run's; with no rules the ids are what they always
were. Open-tab sync is not filtered.

Bookmarks. A node in an excluded subtree is **local-only** on this device:

- Capture: created, changed, moved and removed nodes in it produce no
  operation. A node moved *into* it stops being tracked; a node moved *out of*
  it, with everything under it (minus folders that are themselves excluded), is
  sent as `create` operations reusing the node's objectId if the account has it.
- First import: the walk does not enter excluded subtrees; with include rules it
  enters only included folders.
- Remote apply: an operation whose object lies at or under an excluded folder
  (judged by the account's recorded `move` chain, and for a move or create by
  its destination) is resolved and recorded in field state like any other, but
  nothing is changed in the browser. A move out of an excluded folder therefore
  does apply. Deletes of excluded objects are not applied.
- **Nothing is ever deleted by a rule.** Excluding a folder that already syncs
  **freezes** it on that device: no more changes are sent or applied.
- With include rules, an included folder whose parent is not synced here (its
  parent is outside every included folder) is recorded and created under the
  nearest synced folder or root instead, since no other device could place it
  under a folder this device never sends.
- Mass-delete detection and bookmark restore points (§16) ignore excluded
  subtrees: they are not read into a point (a point is uploaded, so an excluded
  folder must not be in one) and a restore never plans to remove them.

Retroactive purge is out of scope (history visits have no delete operation,
§6): rules are forward-only, and what was uploaded before a rule stays on the
account.

### 17.5 When the effective rules change

Triggered by a ruleset edit, the device being added to or removed from a
ruleset, or a ruleset being deleted. Newly excluded: capture and apply stop
there; nothing is deleted. Newly allowed (an excluded folder lifted, an
include rule added next to others, include rules removed): the device catches
up, in the order of the first import — account bookmarks that are now in scope
but have no node here are created from their recorded field state, linking to a
node the browser already has with the same folder, title and URL instead of
creating a second one; then local nodes still unlinked are uploaded. The folder
rules the catch-up reached are recorded on the device, so an interrupted catch-up
is repeated.

### 17.6 Compatibility

An extension older than the first release with rulesets does not fetch them and
**does not enforce them**. The dashboard shows each device's extension version
and flags assigned devices that are too old or whose version is unknown.
The endpoints and version flag are additive, so an old extension keeps
working against a server with rulesets.

## 18. Sync profiles

The profile descriptor and provider guarantees below are targets for new
implementations. The current Rust baseline advertises only §13. In particular,
its operation quota checks usage before a batch, so a batch may cross the cap.
Strict reservation and admission below must be proven before advertising the
new contract. See the [availability matrix](architecture.md#profile-capabilities).

### 18.1 Selection and negotiation

A connection starts with explicit user selection of **custom** (a particular
Xenon Sync installation) or **hosted** (the designated managed Xenon Sync
origin). Before sending credentials or records, query only the selected
service over authenticated TLS. Custom uses §13's uncredentialed
`GET /api/xenon/v1/version`. Hosted uses the Xenon Sync public `version`
query at its configured deployment. Bind the result to the exact origin and
selection. Reject cross-origin redirects. Never probe arbitrary backend APIs,
other protocols or a second origin on failure.

The v1 descriptor is a JSON object. Both profiles require the exact §13
triple `apiVersion: "v1"`, `protocolVersion: 1` and
`minimumSupportedProtocolVersion: 1`. Profile-aware servers add these fields
at the top level.

| Field | Custom | Hosted |
| --- | --- | --- |
| `protocol` | `"xenon-sync"` | `"xenon-sync"` |
| `capabilitiesVersion` | `1` | `1` |
| `profile` | `"custom"` | `"hosted"` |
| `transport` | `"websocket"` | `"subscription"` |
| `envelopeVersion` | `2` | `2` |
| `history` | Optional, subject to custom settings | Required, `false` |

Only an explicitly selected custom endpoint may return the existing §13
response with **all six** descriptor fields absent. Interpret that single
shape as custom v1 with WebSocket, preserving the §13 feature defaults.
This is the original handshake, never a retry after a different one failed.
For hosted, registration starts closed and requires explicit
`registrationEnabled: true`. Optional restore points, rulesets and live send
require affirmative flags. An omitted feature stays off. Ignore unknown
optional fields within the supported version.

Missing required fields, wrong types, an unsupported version, mismatched
profile or transport, and hosted history support stop the connection with
`unsupported`. Preserve local data and pending work. Never lower a version,
retry without encryption, substitute password login or change profiles.
Revalidate on reconnect before reopening subscriptions. Existing custom
clients retain §13 behavior. [Examples and executable cases](testing.md#portable-sync-vectors)
distinguish the current response from planned descriptors.

### 18.2 Accounts and collections

Account authentication establishes a management session. Hosted content
access additionally requires a current enrolled device grant for this
account and key generation. Verify it for each request, file transfer,
subscription update and live delivery, including work resumed after a
disconnect. [Encryption §10](encryption.md#10-hosted-key-custody) defines
enrollment, recovery, reset and the hosted field inventory. A web session
may manage credentials and request its account inventory, but cannot grant
itself content access. Custom keeps §7, including password prelogin, device
approval, recovery and its dashboard's read-only snapshot.

#### Hosted account API

The hosted workspace implements accounts, replication and the
[vault lifecycle](#hosted-vault-api). The public Convex query
`version:version` returns the §18.1 descriptor with `rulesets` and
`sendTab`, and `restorePoints` for the [file API](#hosted-file-api).

Use the deployment's HTTP actions endpoint with HTTPS, no redirects
and JSON POST bodies of at most 16 KiB under `/api/xenon/v1/accounts/`.
The configured web origin may call every path. An installed browser extension
(`chrome-extension://`, `moz-extension://` or `safari-web-extension://`) may
call only `handoff/finish`, `inventory`, `logout`, `vault/initialize`,
`recovery/begin`, `recovery/finish` and `pairing/begin`; the reply's
`Access-Control-Allow-Origin` names the caller's origin. Every other origin,
`null` included, is refused with 401. An extension's origin proves nothing:
only the session or the handoff secret authorizes a call. Native clients may
omit the HTTP Origin header. WebAuthn client data must carry the exact
expected web origin. Values use unpadded base64url and expiry uses Unix milliseconds.

Every path takes `POST` except `methods`, a `GET` with no session.

| Path | Request | Success (200) |
| --- | --- | --- |
| `methods` | None | `email` (whether email codes work) and `providers` (the configured social providers). It reads the deployment's configuration only, stores and counts nothing, and passkeys are always available. The portal offers only these methods, or every method until this request answers and when it fails. |
| `begin` | Only `purpose`, either `register` or `login` | WebAuthn creation or request options via `@convex-dev/auth`'s passkey component. Registration uses a random 64-byte user handle. Login has no account hint. |
| `passkeys/begin` | Only `accountId`, with a fresh strong session (passkey or social login from the last five minutes; a social login proves a new round trip with the linked provider, not that a credential was entered again, see [encryption §10.1](encryption.md#hosted-account-implementation)) | WebAuthn creation options for another passkey on this account. 409 `passkey_limit` at 10 passkeys. |
| `passkeys/remove` | `accountId` and `passkeyId`, with a fresh strong session | Empty object. Ends every other session of the account and keeps the caller's. 409 `last` if removing it would leave zero strong sign-in methods (passkeys + social providers), and no session ends. Another account's passkey is refused with 401. |
| `finish` | The WebAuthn public-key credential JSON, including client data | `accountId`, ES256 JWT `token`, `expiresAt`, `method`, `scope: "manage"`, and `renewAt` for a passkey or social sign-in. No refresh token: a session ends at `expiresAt` unless `renew` replaced it, and the client signs in again. A web client keeps the token in memory and may keep it in the tab's `sessionStorage` so a refresh stays signed in; never in `localStorage`, a cookie or a URL. The same holds for the last inventory and profile it received, which it drops with the session. Finishing a `passkeys/begin` ceremony opens no session and returns an empty object. |
| `oauth/begin` | `provider` (`apple`, `google`, or `github`), `redirectTo` (must match the configured RP origin: `/sign-in` for the portal, `/oauth/app` for [Xenon Browser](#sign-in-in-xenon-browser)), and optional `reauth` | `redirect` URL and ephemeral `state` for PKCE authorization against `/oauth/<provider>/callback`. With `reauth`, Google's URL carries `prompt=login`, a request the provider may ignore: the provider can answer from its existing browser session, so a social re-authentication does not prove a credential was entered again. 503 `unavailable` when that provider is not configured. |
| `oauth/finish` | `provider`, one-time `code` (returned as `convexAuthCode` on `redirectTo`; errors arrive as `convexAuthError`), `state`, optional `mode` (`signIn`, `link`, or `reauth`), and `accountId` with a live session for `link` (fresh) or `reauth` | Sign-in or re-auth returns the `finish` session fields (`method` set to the provider). Linking returns an empty object. 403 `closed` on new signup when registration is off; 409 `conflict` if already linked to another account. |
| `oauth/remove` | `accountId` and `provider`, with a fresh strong session | Empty object. Ends every other session of the account and keeps the caller's. 409 `last` if removing it would leave zero strong sign-in methods, and no session ends. |
| `handoff/begin` | `accountId` and `verifier`, the lowercase hex SHA-256 of an installed client's secret, with any live session except one opened by a handoff | Empty object. The holder of that secret can open one session within two minutes, while this session is live. A `verifier` already waiting is refused with 401. |
| `handoff/finish` | Only `secret`, 32 random bytes in unpadded base64url. No session | The `finish` session fields (`method: "handoff"`). Works once. 409 `capacity` at the session limit spends the secret too. |
| `inventory` | Only `accountId` and an HTTP `Authorization: Bearer <token>` header | `accountId`, enrolled `devices` count, `enrolled` device IDs in enrollment order, `activity` for each of them in the same order (`online`: connected now; `sync`: `off` without a chosen collection, else `behind` or `current` by its acknowledged cursor; `sentAt`: its last accepted change; `seenAt`: the end of its last connection; both null when unknown), `vault` (`empty`, `ready`, `rotate` after a removal or `erasing` after a reset), `kit` (`none`, `unconfirmed` or `confirmed`), `deviceLimit`, `remainingBytes` under the account limit, `restorePoints` (how many are stored), `lastPoint` (`createdAt` and `bookmarkCount` of the newest, or null), `remainingPointBytes` under the restore point budget, `email` (whether a verified address is attached), `passkeys` (`id` and `createdAt` in creation order), and `providers` (linked social provider names). No grant, key, label, OAuth profile or credential data. Show each device under a generic alias. This is the web half of a user export. |
| `renew` | Same as inventory, with a strong session | The `finish` session fields for a session that replaces this one, for another hour and at most 12 hours after the sign-in. `renewAt` says from when to ask again and is absent once renewing gains nothing. It proves nothing new: the five-minute freshness still counts from the sign-in. The old session ends within two minutes, so a lost reply can be asked for again. An `email` or `handoff` session is refused with 401. 409 `capacity` while more than eight sessions are live, or three from the same sign-in. The portal renews only while its page is visible. |
| `logout` | Same as inventory | Empty object. This session and every one renewed from the same sign-in are invalid immediately. |
| `email/begin` | `email` alone to sign in, or `accountId` and `email` with a fresh strong session to attach or change the address | `challenge` and `expiresAt`. The same reply for known and unknown addresses. Only a known address, or the one being attached, receives a six-digit code. |
| `email/finish` | `challenge` and `code`, plus `accountId` with the same session when attaching | Sign-in returns the `finish` session fields (`method: "email"`). Attaching returns an empty object and replaces any previous address. |
| `email/remove` | Only `accountId` with a fresh strong session | Empty object. Other sign-in methods are unaffected. |

An invalid proof, origin, session or request returns 401. Closed signup
returns 403 at `begin`. The descriptor reports registration disabled when
the account cap or public allowance is full. Both `begin` and `finish`
check capacity and return 409 if full. Issued options reserve no slot.

Email is optional and never replaces a strong sign-in method (a passkey or a
linked social provider). A code expires after 10
minutes, works once and is spent after five wrong entries. A spent code
still counts as live until it expires. An address has at most three live
codes, so at most 15 wrong guesses per code lifetime; a fourth request
returns 429 whether or not the address is known. An account attaching
addresses also has at most three live codes. A wrong, expired, used or unknown code returns the same 401.
Attaching an address that already belongs to another account returns 409
after the code is proven. A session opened by an email code can read the
inventory and sign out but cannot attach, change or remove an address.
Those need a strong session issued within the last five minutes. If no code
arrives, request another; a delivered code stays valid until it expires.
Email paths return 503 `unavailable` when the deployment has no lookup keys
or mail transport. Passkey and social sign-in are unaffected.

An explicit 429 from `finish` means the request window was exhausted
**before** challenge consumption. Wait for the next window and retry the
identical `finish` request if its challenge is still valid. For an expired
challenge or a rejected proof, restart the ceremony. If a registration
response was lost, try discoverable sign-in first. Never replay an
enrollment with an unknown outcome or assume it created a vault.

#### Sign-in in Xenon Browser

Xenon Browser is its own account client. It calls the paths above itself,
without an `Origin` header, and holds the session `finish`, `oauth/finish` or
`email/finish` returns. A passkey or social sign-in gives it the same strong
session the portal gets, for the same calls, so it needs no
[handoff](#hosted-portal-handoff). `methods` says which providers and whether
email to offer. The app keeps the token out of logs, URLs and synced data.

**Passkey.** `begin` with `register` or `login`, or `passkeys/begin`, returns
the options for AuthenticationServices. The relying party ID is the account
host, and the app's `webcredentials:<account host>` entitlement lets it use
that host ([deployment](deployment.md#xenon-browser-sign-in)). `finish` takes the
credential as WebAuthn JSON: `id`, `rawId`, `type`, `clientExtensionResults`
(an empty object if there are none) and `response`. The client data stays as
the system made it, with `https://<account host>` as its origin.

**Apple, Google and GitHub.** All three work the same way. Sign in with
Apple's own sheet is not used: its token is not a one-time code of this flow.

1. The app calls `oauth/begin` with the `provider` and
   `redirectTo: "https://<account host>/oauth/app"`. That path is fixed. It
   keeps the returned `state` in memory, bound to this attempt, and never puts
   it in a URL, a log or storage.
2. It opens `redirect` in an `ASWebAuthenticationSession` with the callback
   `.https(host: "<account host>", path: "/oauth/app")`. Apple gives such a
   callback only to an app that the host names in its association file. A
   custom scheme is not used, because another app can claim one, and
   `oauth/begin` refuses it.
3. The system returns the callback address to the app without loading it. It
   carries either `convexAuthCode` or `convexAuthError`, and never `state`.
4. The app calls `oauth/finish` with the `provider`, that code and the `state`
   it kept. To link, it adds `mode: "link"`, `accountId` and a fresh strong
   session. To confirm a recent sign-in it sends `reauth: true` in step 1, then
   `mode: "reauth"`, `accountId` and its live session here. The new session
   replaces the old one in the app.

The person has 10 minutes at the provider. The code then works once, for two
minutes, and only with the `state` of the same `oauth/begin`.

| What happened | What the app gets |
| --- | --- |
| The person closed the sheet | `canceledLogin` from the system and no address. Drop the `state`. |
| The person declined at the provider | `convexAuthError=access_denied` |
| More than 10 minutes at the provider | `convexAuthError=expired` |
| The provider's answer could not be verified | `convexAuthError=oauth_error` |
| A provider answer is used twice | A page of the service that says so. It never returns to the app; the person closes it. |
| The code is used twice, is older than two minutes or comes with another `state` | 401 `denied` from `oauth/finish`. A wrong `state` does not spend the code. |
| `redirectTo` is on another origin or scheme | 401 `denied` from `oauth/begin` |
| `reauth` with an identity that is not linked to the account | 401 `denied`. The old session stays. |
| `link` with an identity of another account, or a second one of the same provider | 409 `conflict` |
| Registration is closed and nobody has this identity | 403 `closed` from `oauth/finish`, or from `begin` with `register`. The code is spent. |
| No room for another account or session | 409 `capacity` |
| Too many requests | 429 `limited` |
| The provider is not configured | 503 `unavailable` from `oauth/begin` |

To try again after any of these except 429, the app starts over at
`oauth/begin`. A 429 spent nothing, so the same call can be repeated later. The
app shows its own words for a known error and never the text of the address.

**Email.** `email/begin` and `email/finish` need no browser and work as for
every client. The session is weaker, as described above.

**The callback in a browser.** `/oauth/app` is also a page of the portal, for
an address that reaches a browser after all. It removes the code or the error
from the address, asks the person to go back to the app and calls nothing. It
does not use, show or pass on the code, which is worthless without the `state`
in the app. Only the portal's own callback `/sign-in` finishes a sign-in there.

[Recorded requests and replies](testing.md#native-sign-in-examples) cover each
method and most of these errors.

#### Live account state, name and picture

A signed-in portal keeps one connection to the Convex deployment, with its
session token as the identity. It subscribes to `accounts:inventory` and
`profile:mine`, so a change made anywhere shows at once and nothing polls or
needs a refresh. Both take only `accountId`, recheck the live session on every
run and never answer for another account. An installed client keeps using the
`inventory` path.

| Function | Kind | Arguments | Result |
| --- | --- | --- | --- |
| `accounts:inventory` | Query | `accountId` | The `inventory` reply, or null once the session has ended. The portal then signs out. |
| `live:look` | Mutation | `accountId` | Null. Asks the connected devices to answer (§18.5), so that the inventory shows who is there now. |
| `profile:mine` | Query | `accountId` | `name` and `image` (bytes), each null when not set, or null once the session has ended |
| `profile:set` | Mutation | `accountId` and `name`, `image` or both, with any live session. Null removes one, and one left out stays. | `saved`, `denied`, `invalid`, or the rate limit reply of the vault API |
| `profile:forDevice` | Query | A device's proof | The same as `profile:mine`, or null for a refused grant |

A name has 1 to 40 characters, no space at either end, and no control or
text-direction characters. A picture is a JPEG of at most 64 KiB. The service
checks its size and signature and stores it as it came. Both are readable by the
service
([encryption §10.2](encryption.md#102-changes-of-trust)). The portal accepts an
image file of at most 1 MB or one of its icons, crops it to a square and
encodes it as 256 × 256. A picture made of an icon carries that icon and the
name of its color in a comment of the JPEG, so that it can be painted anew.
Clients show it only as a `data:` image.

#### Operator recovery transport

Only the separate [deletion ledger](deployment.md#independent-deletion-ledger)
accepts `POST /fences`. Account clients never contact it. The source sends
an environment-specific bearer key and a JSON object with `rows` and
`through`. Each of at most 100 rows contains only `kind` (account, device,
kit or reset), random `id`, `at` and `expiresAt` in Unix milliseconds.
`through` is null except on the final page, which carries the copy's start
time. The receiver acknowledges a committed page with 204, refuses missing
or incorrect authorization with 403 and rejects invalid pages with 400.
After any failure the next run repeats the full pass. The operator reads
the ledger internally. There is no HTTP read or delete route.

#### Hosted portal handoff

The account portal (`web/src/hosted/`) manages the account and never
creates, receives, or holds encryption keys or a recovery kit: an installed
client does all cryptographic work. The portal communicates with an installed
client on the same device through `window.postMessage` messages in the
portal's own window, version 1. Both sides post with the portal's origin as
target and accept only messages whose origin is the portal's. An installed
extension pins its content script and background origin check strictly to
`https://account.xenonbrowser.com`. Each message is an object with
`channel: "xenon-account-handoff"`, `v: 1`, `type` and `nonce`; a reply
repeats the request's `nonce`.

| `type`           | From   | Fields                                                                             | Meaning                                                                             |
| ---------------- | ------ | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `hello`          | Portal | None                                                                               | Is a client listening?                                                              |
| `ready`          | Client | `actions`, the subset of `setup`, `pair`, `recover`, `restore`, and `vault`        | A client listens and advertises supported actions.                                  |
| `open`           | Portal | `action`; for `restore` also an optional `point` and `folder`                      | Open the client's screen for `action`.                                              |
| `opened`         | Client | `action`, optional `verifier`                                                      | The client shows that screen. `verifier` asks for a session of its own.             |
| `authorized`     | Portal | `action`, with the `nonce` of `open`                                               | The service accepted `verifier`. The client can redeem its secret now.              |
| `declined`       | Client | `action`                                                                           | The client will not open it.                                                        |
| `vault.unlock`   | Portal | None                                                                               | Request an explicit extension-approved Vault bridge session for this tab.           |
| `vault.unlocked` | Client | `sessionId`, `capabilities` (`bookmarks`, `tabs`, `devices`, `edit`, `points`, `icons`), `expiresAt`, `endsAt` | User approved in the client's own UI; ephemeral session opened in client memory.    |
| `vault.denied`   | Client | `reason` (`declined`, `unconfigured`, or `timeout`)                                | Unlock was declined, timed out, or the client has no connected Vault.               |
| `vault.read`     | Portal | `sessionId`                                                                        | Read current decrypted bookmarks, folders, tabs, windows, groups, and device names. |
| `vault.snapshot` | Client | `snapshot` (`bookmarks`, `folders`, `tabs`, `windows`, `tabGroups`, `devices`, `loadedAt`) | Decrypted view assembled inside the client (no keys, tokens, history, or incognito).|
| `vault.mutate`   | Portal | `sessionId`, `mutation`                                                            | Apply one validated edit in the client: see below.                                  |
| `vault.mutated`  | Client | `snapshot`                                                                         | Mutation applied and queued for encrypted sync; returns the updated snapshot.       |
| `vault.changed`  | Client | `sessionId`, `snapshot`                                                            | Sent without a request: what an unlocked page shows has changed.                    |
| `vault.check`    | Portal | `sessionId`, `ids` of at most 25 bookmarks                                         | Ask each site whether the page still exists. No `ids` ends the check.               |
| `vault.checked`  | Client | `links`, each an `id` and a `state` (`ok`, `gone`, `unreachable`, or `skipped`)    | What the sites answered.                                                            |
| `vault.icons`    | Portal | `sessionId`, `ids` of at most 100 bookmarks                                        | Get the icons of the bookmarks' sites.                                              |
| `vault.iconSet`  | Client | `icons`, each an `id` and an `icon` (a PNG `data:` URL, or null)                   | The icons this browser has.                                                         |
| `vault.points`   | Portal | `sessionId`                                                                        | List the account's restore points.                                                  |
| `vault.pointList` | Client | `points`, each with `id`, `kind`, `createdAt`, `deviceId`, `bookmarkCount`, `pinned` | The restore points, newest first.                                                  |
| `vault.compare`  | Portal | `sessionId`, `point`, optional `until`                                             | What changed after `point`, up to the point `until` or up to now.                   |
| `vault.compared` | Client | `counts` and `changes`                                                             | The number of items `added`, `removed`, `edited` and `moved`, and at most 500 of them. |
| `vault.lock`     | Portal | `sessionId`                                                                        | Close the ephemeral bridge session immediately.                                     |
| `vault.locked`   | Client | None                                                                               | Bridge session closed.                                                              |
| `vault.error`    | Client | `code` (`locked`, `invalid`, `unsupported`, `declined`, or `failed`)               | Session expired/locked, invalid URL/input, unsupported op, declined, or failed.     |

No message carries an account ID, auth token, account key, wrap, or recovery
kit. A client performs all encryption and decryption inside its own process. For `open`, the portal waits three seconds for
`ready`. Without it, the portal tells the user that no app answered and how to
install one; without the action in it, that the app in this browser can't do
this now. A client that sent `ready` answers `open` with
`opened` or `declined` once its window exists, however long the browser takes to
create it. It declines when the screen then doesn't show itself within ten
seconds. The portal treats 30 seconds without an answer as `declined`. `opened` means only that the client's screen is showing: the portal
shows a result only once `inventory` reports it.

An extension cannot run the portal's passkey or social sign-in, because both
are bound to the portal's origin. It gets its own management session, which
`setup`, `pair` and `recover` need, like this:

1. For each `open`, the client makes a new secret of 32 random bytes and
   answers `opened` with `verifier`, the lowercase hex SHA-256 of the secret's
   base64url text. The secret never leaves the client's own process until step 3.
2. The portal calls `handoff/begin` with its own session, then posts
   `authorized`. If the service refuses, it posts nothing and shows the error.
3. The client sends the secret to `handoff/finish` and learns the account ID
   and its token from that reply only. It redeems only after `authorized` for
   the `nonce` it answered, and drops the secret after two minutes.

The session lasts 15 minutes, is held in memory and can be signed out on its
own. It counts like an email session: it can claim an empty vault, recover
with a kit, request pairing, read the inventory and sign out, but cannot
change sign-in methods, remove a device, start over, delete the account or
authorize another client.

A client answers `hello` only once the user chose a Xenon Account in the
client itself. Until it is enrolled it offers `setup`, `pair` and `recover`,
and forgets the choice on cancelling or when the browser closes. A client that
was removed from the account offers the same three. For it they open its
settings, where it leaves the account before it can join again. An enrolled
client offers `setup` (its settings, to confirm the kit or rotate), `pair`
(requests waiting for approval), `restore` (its restore points) and `vault`.
Self-hosted and unconfigured clients stay silent on every message, including
one they would otherwise refuse. A client opens a screen only for an `open`
sent while the page has transient user activation, and a new one replaces it.

`vault` is served by enrolled hosted clients only. The portal
never auto-unlocks on page load. `vault.unlock` MUST open an approval prompt in
the installed client's own trusted UI (never in the page) and wait for explicit
user approval bound to that approval window. The client opens that prompt only
for a `vault.unlock` sent while the page has transient user activation (right
after a click), and not within 10 seconds of a declined or timed-out unlock
prompt from the same tab; otherwise it answers `vault.denied` with `declined`
at once. Its approve button stays disabled for 500 ms after a prompt opens,
while cancelling works immediately. Approved sessions live only in
client memory, are bound to the requesting tab and exact portal origin, expire
after 15 minutes of inactivity or 60 minutes total, and are revoked immediately
on `vault.lock`, tab close, off-origin navigation, or portal sign-out.
Only a request sent while the page has transient user activation counts as
activity: what the page asks by itself keeps no session open. `expiresAt` is
when the session ends without activity and `endsAt` when it ends in any case.
The client announces neither, so the portal keeps the same two times and then
locks itself and drops everything decrypted. A person who only reads or searches
asks the client for nothing, so the portal sends a `vault.read` for a click or
key at most once per tenth of the inactivity limit. A reply that arrives after
the portal locked is dropped.
After the first `vault.read` a client sends `vault.changed` when a sync or a
local edit changes the data, at most four times a second. It answers no
request, so the portal accepts it only for the session it has open and keeps the
snapshot with the newest `loadedAt`. It never extends the inactivity limit.
`vault.read`, `vault.changed` and `vault.mutate` enforce the device's sync switches
(`syncBookmarks`, `syncTabs`, `syncTabGroups`) and effective rulesets
(`excludeFolder`, `includeFolder`, `blockDomain`, `blockPattern`, `blockLocal`):
disabled collections and excluded or blocked items are omitted and rejected.

A `mutation` has an `op` and that operation's fields:

| `op` | Fields | Meaning |
| --- | --- | --- |
| `bookmark.create` | `title`, `url`, `parentId` or null | Add a bookmark. |
| `bookmark.update` | `id`, `title`, `url` | Change one. |
| `folder.create` | `title`, `parentId` or null | Add a folder. |
| `folder.rename` | `id`, `title` | Rename one. |
| `items.move` | `ids`, `parentId`, `beforeId` or null | Move bookmarks and folders, in the order of `ids`, before the sibling `beforeId` or to the end of `parentId`. |
| `items.delete` | `ids` | Delete bookmarks and folders with everything inside them. |
| `device.rename` | `deviceId`, `name` | Rename a device. |

`vault.mutate` accepts only `http:` and `https:` URLs for bookmarks and only IDs
and parents present in the session's last returned snapshot. A folder in that
snapshot with `builtIn` set, such as the bookmarks bar, belongs to the browser:
it can be moved into but not renamed, moved or deleted. A folder never moves
into itself. The client opens a confirmation prompt in its own UI before
deleting more than 10 items or any folder that has children. A prompt for one
folder names it by the title it had before the session first renamed it, so it
never shows a name the page chose; one for several says how many.

`vault.check` never tells Xenon an address: the client asks each site directly,
without cookies or a referrer. The first one of a session opens a prompt in the
client's own UI, only right after a click on the page, and that prompt asks the
browser for access to all sites. The client gives the access back once the
portal sends no `ids`, the session ends, or its worker starts again, so the next
check asks again. No `ids` also closes a prompt that is still open, and access
granted after that is given back at once. An ID that is no longer in the
session's last snapshot is `skipped`. A link is `gone` only for a 404 or 410 answer to a `GET` and
`unreachable` when no answer comes. Addresses that are not on the public web
(private and local hosts, IPv6 literals, and any with a username or password)
are `skipped` without a request. This looks at the bookmarked address only: the
browser follows a site's redirects, wherever they lead, as it would for a click
on the link, because many sites answer the old address with one.

`vault.icons` needs the capability `icons`, which clients in Firefox lack. The
client takes the icons out of the browser's own store and asks no site and no
service for them. The browser has icons only of pages it was on, so an address
the portal itself put into a bookmark gets null until the client's worker starts
again; otherwise the page could find out which sites are in the history. An ID
that is not in the session's last snapshot gets null too.

`vault.points` and `vault.compare` need the capability `points`. The client
downloads and opens the points itself and leaves out what the device's rulesets
exclude. A change carries `id`, `change`, `kind`, `title`, `url`, `inside` (how
many more items went with a folder), `folder` (its `id`, `path` and whether it is
`restorable`), `movedTo` and `was`. The bridge cannot restore: the portal sends
`open` with `restore` and the `point` and `folder` to start from, and the client
shows its own preview and confirmation. `folder` may be a built-in one.

Hosted clients never expose browsing history or incognito tabs over the bridge.
A device whose label the client cannot open comes with an empty `name`; the
portal then keeps its generic alias. While the service is out of reach, the
client sends the names it read last.

#### Hosted vault API

[Encryption §10](encryption.md#hosted-vault-implementation) defines what
each value proves. Keys and wraps are opaque to the service: a raw
uncompressed P-256 public key in unpadded base64url (87 characters starting
with `B`), a client-sealed string of at most 1,024 characters, or a keyring
of at most 12,288. A device `verifier` is the lowercase hexadecimal SHA-256
of its 43-character secret. A kit is `kitId` (43 characters), `verifier`
(the same SHA-256 of the encoded `recoveryAuthKey`) and `wrap`. Each
`device` is `publicKey` (its identity key) and `verifier`.

These account paths take `accountId` and the bearer session like
`inventory`. A malformed body, wrong proof or refused session returns 401.

| Path | Request | Success (200) |
| --- | --- | --- |
| `vault/initialize` | `device` and `kit` | `deviceId` and `generation`. 409 `exists` once the vault has a kit or device, 409 `erasing` during a reset and 409 `quota` at the device limit. |
| `recovery/begin` | `kitId`, `generation` and `proof` (`recoveryAuthKey`) | The kit's `wrap` and any `keyring`. |
| `recovery/finish` | The same, plus a new `device` and a replacement `kit` with a new `kitId` | `deviceId` and `generation`. The old kit stops working. |
| `pairing/begin` | `publicKey` (the ephemeral pairing key) and `device` | `requestId`, intended `deviceId`, `generation` and `expiresAt`, five minutes ahead. 429 `limited` with three live requests. |
| `devices/revoke` | `deviceId`, with a passkey session | Empty object. |
| `reset/begin` | Nothing else, with a passkey session from the last five minutes | `confirmation` and `expiresAt`, two minutes ahead. |
| `reset/finish` | `confirmation`, with a passkey session from the last five minutes | Empty object. Erasure follows. |
| `delete/begin` | Nothing else, with a passkey session from the last five minutes | `confirmation` and `expiresAt`, two minutes ahead. |
| `delete/finish` | The `delete/begin` confirmation, with a passkey session from the last five minutes | Empty object. The account is deleted. A reset confirmation cannot delete and a deletion confirmation cannot reset. |

Installed devices call Convex functions with the §18.3 proof (`accountId`,
`deviceId`, `generation`, `token`) unless noted. Refusal returns null,
false or `denied`.

| Function | Arguments | Result |
| --- | --- | --- |
| `vault:pending` (query) | Proof | Undecided, unexpired requests at this generation: `requestId`, `deviceId`, `publicKey`, `expiresAt`. |
| `vault:approve` | Proof, `requestId`, the compared requester `publicKey`, `approverKey` and sealed `grant` | `approved`. `expired` for a decided, expired or voided request. `denied` for a different key. |
| `vault:deny` | Proof and `requestId` | True if the request was undecided. |
| `vault:collect` | `accountId`, `requestId`, `generation` and the requester's device `token`, no proof | `pending`, `denied`, `expired`, `quota`, or once `{deviceId, approverKey, grant, keyring?}`. A stale generation returns `denied`. Another account or a wrong token returns `expired`, the same as an unknown `requestId`. Only the requester sees `denied` for a denied request. |
| `vault:state` (query) | Proof | `kit` (`kitId`, `confirmed`) or null, `rotate`, and each device's `deviceId`, `active`, `publicKey` and sealed `label`. |
| `vault:confirmKit` | Proof, `kitId` and `proof` | True when the proof matches the current kit. |
| `vault:replaceKit` | Proof and a `kit` with a new `kitId` | True. The new kit starts unconfirmed. |
| `vault:revoke` | Proof and `target` device ID | True if it existed. Requires rotation before new writes. |
| `vault:rotate` | Proof, `wraps` (`deviceId`, `wrap`) for exactly the active devices, a new `kit` and optional `keyring` | The new generation, or null if the set, kit or generation is wrong. |
| `vault:rekey` (query) | `accountId`, `deviceId` and `token`, no generation | `generation`, this device's `wrap` and any `keyring`, after a rotation. |
| `vault:describe` | Proof, `target` device, `sealed` and `revision` | `accepted`, `conflict` unless `revision` is exactly one more, `rotation_required`, or `denied`. Sets the label of `target`. |

A client that asks to join shows the approval phrase and a QR code of
`xenon-pair:1:<requestId>:<deviceId>:<publicKey>`, the three values as
`vault:pending` lists them. A scanning approver reads the request from
`vault:pending` and refuses unless all three match. The code holds nothing
secret, but only the user's own scan or comparison shows that a request is theirs.

`live:watch` (§18.5) hints that these requests changed. A decision never travels in a hint.
After a lost `vault:approve` reply, read `vault:pending` again. After a
lost `vault:collect` reply, call it again: `expired` means it was consumed,
so check the device secret and pair again if needed. After `vault:rotate`
with an unknown outcome, call `vault:rekey`. While `vault` is `rotate`,
`sync:append` rejects new writes with `rotation_required`, and identical
replays still return `duplicate`. `vault:describe` and `live:send` also
return `rotation_required`. A reset's erasure passes are bound to its
generation, so a pass left over from an earlier reset changes nothing.

Deletion ends every session, grant, listener and pairing of the account,
removes its passkeys, email lookup, kit, keyring and profile in the same
transaction, then runs the reset's erasure. Its last pass removes the
account itself. Sign-in, inventory and every device call fail from the
moment `delete/finish` returns.

#### Hosted collection scope

Hosted admits encrypted bookmarks and folders, opt-in device-scoped tabs,
windows and groups, encrypted settings and rules, and encrypted snapshots
and restore points. Sent links are separate. Only installed clients may
prepare, decrypt, preview or apply this content. Reject other collections at
both admission and application. In particular, reject history visits, imports,
visit counts and buckets even if encrypted. Never sync private browsing data,
passwords, cookies, sessions, authentication links or page images. The service
can enforce visible types and shape. Only the client can check plaintext.

A desktop client takes part as follows. The choice belongs to the device and is
kept with it.

- A device that just joined takes part in nothing. Bookmarks, tabs and, only
  together with tabs, tab groups are chosen one by one. The client stores a
  choice only once `sync:select` confirmed it. History, extensions and
  assigned rulesets are not offered.
- Before bookmarks are turned on, the client reads the account through
  `archive:read`, which returns everything whatever is selected, and shows how
  many bookmarks and folders are new here, new in the account and in both.
  Neither side changes until the user confirms. Before tabs are turned on it
  shows how many are open.
- A first merge compares this browser with the account's **final** state, after
  all pages are read: what the account once held and deleted or renamed says
  nothing about a bookmark here. An account object takes over a local node with
  the same title, URL and parent, in order, each node once, so real duplicates
  stay as many as they were. What only the account has is created, what only
  this browser has is uploaded, and nothing is deleted. An interrupted merge
  starts again and links what it already made. Once bookmarks are on, a bookmark
  made on two devices is two bookmarks.
- Siblings are ordered by `position`. An incoming object goes between its
  neighbours by position. Nodes already in place are not moved.
- Turning bookmarks off keeps the browser's bookmarks and forgets which account
  objects they are. Turning them on later is a first merge again. Turning tabs
  or groups off first ends (`close`, `delete`) what this device shared of them.
  Until the service accepted that, they stay on and the client says why.
- Another device's tab opens only when the user asks, as a copy: it is a new tab
  of this device, and the original stays open and listed where it is. At start
  a device ends the tabs of its previous session.
- Never send, list or offer a tab of a private window, an address other than
  `http:` and `https:`, one that holds a user name or password, or a page of the
  account portal or account service. A shared tab that goes to one is closed for
  the other devices.

### 18.3 Data operations and retries

The custom profile has the same wire format on PostgreSQL and SQLite.
Only the server selects a database. Both keep account and device IDs,
device sequence ceilings, object ownership, tombstones and the account
cursor across restarts and compaction. A local SQLite writer that cannot
acquire its lock fails the request. Retry using the same operation IDs
and sequences under the rules below.

- Scope every read, write, receipt and subscription to the authenticated
  account and active namespace. Issue opaque account and device IDs. Keep
  §1 object IDs and §3 operation IDs stable across retries. Bind the writer
  to the grant. A revoked or foreign principal receives no data, even on a
  duplicate request. Hosted omits §3's diagnostic wall clock and uses the
  active key generation. Use exact integer counters, never floating-point
  approximations or provider row IDs as cursors.
- Append in ascending device sequence. Preserve §10.2 per-operation results.
  In one transaction check authorization, collection, ownership, idempotency,
  sequence and limits, allocate the next account cursor, store the opaque
  record, update sequence and ownership ledgers, tombstone state and usage.
  Apply the same limit check to simultaneous requests against account and
  global capacity. A rejected operation consumes no cursor, sequence or
  bytes. Readers and notification sources see the entire commit together.
- A retry reuses the exact operation ID, sequence and bytes. Report
  `duplicate` with no new effect, charge or event, even at quota. Preserve
  sequence ceilings through compaction so old device replays cannot become
  new writes. Keep §5 and §10.2's custom replay results. A duplicate receipt
  never acknowledges intervening downloads. On an ambiguous response,
  reconcile by ID or retry the identical idempotent operation. Never mint
  another ID for it. Reconcile non-idempotent actions before retrying.
- Charge retained encoded payload bytes and published file bytes once.
  Count pending reservations against headroom. Release charges in the
  transaction retiring a reference, including compaction and deletion.
  Account for replacement snapshots and surviving references before freeing
  the old log. Physical cleanup backlog still counts toward storage capacity.
  Expose the applicable limits and remaining capacity to authorized clients.
  At quota preserve pending edits and allow reads and cleanup.

#### Hosted replication API

Use the selected Convex deployment for the entire connection. Each call
takes `accountId`, `deviceId`, `generation` and a secret device `token`
([encryption §10](encryption.md#10-hosted-key-custody)). A management token
cannot authorize these calls. Denial returns null, false for a boolean
mutation, or `denied` for live send. Stop the connection on lost access.
The public functions never issue grants.

- `sync:select` replaces the device's `collections` with any subset of
  `bookmarks`, `tabs`, `settings` and `rules`. Initially empty. Stop the
  old listener and discard in-flight pages when selection changes.
  On expansion rebuild from the snapshot and replay the retained log,
  since old acknowledgements include deliberately skipped records.
- `sync:append`, `sync:compact`, `points:begin`, `points:chunk` and
  `points:publish` share one token bucket per account: by default a burst of
  120 calls, refilled at two a second. Over the limit, an authenticated call
  returns `{error: "rate_limited", retryAfterMs}` before anything else is
  checked and changes nothing. Keep the operations pending and retry the
  identical call after `retryAfterMs`.
- An installed client treats each refused operation of `sync:append` as follows,
  and the browser keeps the user's local change in every case:

  | Reason | Client |
  | --- | --- |
  | `rotation_required`, `storage_quota_exceeded`, `cursor_exhausted`, `revision_conflict`, and `batch_blocked` behind them | Keeps the refused operations queued, unchanged and in order, sends nothing after them, and shows the reason. It still downloads. The next cycle tries again. |
  | `sequence_retired`, `sequence_out_of_order` | Gives the operation the next free sequence number, behind what is queued. ID and Lamport value stay, so it is arbitrated as when it was made. |
  | `operation_conflict` | Counts it as accepted. An ID is used for one change only, so the service already holds it: its reply was lost, and the change was sealed again under new keys since. |
  | `unsupported_collection` for a collection chosen here | Selects its collections again and retries as for a passed sequence. |
  | Any other | Drops the operation from the queue. |

  An operation queued before a key change is sealed again under the current keys
  before it is sent ([encryption §10.3](encryption.md#103-record-protection)).
- `sync:append` takes 1–64 `operations` in §10.2 order and returns that
  section's receipt. Use canonical lowercase UUIDs, UUIDv7 object IDs,
  positive safe integer sequence and Lamport values, `encryptionVersion: 1`
  and the exact v2 envelope. The ciphertext is at most 24,576 unpadded
  base64url characters. No diagnostic clock or extra fields. A malformed
  request shape fails validation before the batch runs. A quota or
  revision conflict blocks the remaining new writes in that batch so
  a retry cannot be mistaken for an old sequence. Reconcile the refused
  prefix before sending later work. An authenticated identical replay
  returns `duplicate` even after deselection or compaction. A conflicting
  reuse of the ID returns `operation_conflict`. An old sequence without a
  matching receipt returns `sequence_retired`. Retain the pending edit
  and reconcile it against current state before issuing a new write. Retain the device ID and sequence
  ceiling across key rotation. Never assign a retired ID to a new device.
- Use §6 verbs for bookmarks, folders, tabs, windows and groups. Only the
  originating device writes a tab, window or group. Settings and rules
  use `settings` and `ruleset` with `set` (full state) or `delete`. Only
  rulesets carry `revision`, starting at 1 and advancing by exactly one
  per write. A conflict requires reading and reconciling the latest
  revision first. Installed devices perform matching after decryption.
- `sync:changes` takes `cursor`. It scans up to 64 entries strictly
  after it, in cursor order. `operations` contains only selected entries.
  `nextCursor` covers the scanned prefix, even on an empty filtered page.
  Continue while `hasMore`. A non-null `error` uses §10.1's snapshot
  recovery. Only a durable `cursor` advances the device acknowledgement:
  the one given to `sync:acknowledge`, or the optional `cursor` of
  `sync:append` and `live:renew`. It cannot lower it or exceed the head.
  When an append's `cursor` was the head, it also acknowledges the
  entries that append accepted. All three also extend the lease of the
  device's open listener (§18.5). A connected client acknowledges about 10
  seconds after the pages it applied, at most once a minute, and only when
  no append or renewal said so meanwhile. Pages that held only tabs wait
  for the next of those. It acknowledges at once before it compacts.
- `sync:compact` folds at most 64 entries, or about 4 MiB, through the minimum current
  grant acknowledgement into the snapshot. It returns the retained `floor`
  and whether there is `more` to fold. Repeat while there is. The transaction retires the
  corresponding log entries, keeps the ownership and sequence ledgers
  and charges each surviving encrypted layer once. A winning delete
  retires superseded ciphertext only when compaction reaches the last
  accepted operation for that object. Keep the base for any pending
  partial edit across page and acknowledgement boundaries. Preserve
  unresolved bookmark edits on a Lamport tie with the deletion candidate.
  After a decisive bookmark deletion retires its base, a late partial
  write returns `restore_required`. Keep the local candidate and require
  an explicit, higher-order full restore before editing again.
- `sync:usage` returns `used` (compact JSON envelope bytes), `reserved`,
  account `limit`, `remaining`, `pageSize` and `batchSize`. `remaining` is
  the smaller of the account's headroom and what the global limit can still
  give it: its unspent lease plus the bytes no account has leased.
  Each live object reserves 256 bytes under both limits for its next
  winning `delete` or `close`. Keep the entire encrypted cleanup envelope
  within 256 encoded bytes to guarantee admission at quota. Only the
  winning transition spends that reservation. A restore reserves again.
  Retained tombstones still count against usage. The separate receipt
  budget returns account `receiptLimit`, occupied `receiptSlots` and
  `remainingReceipts` under both limits. Count each committed operation
  and reserve one additional receipt per live object for cleanup.
  Compaction does not release receipts. At either limit reject new
  work with `storage_quota_exceeded` and keep identical retries available.
  Accounts lease global capacity in slabs of 32 KiB and 256 receipts, so a
  write within its lease touches no shared row. A free that leaves more
  than two slabs unspent returns all but one; erasure returns the whole
  lease, and removed restore point bytes return once they are gone. Near
  the global limit an account can therefore get `storage_quota_exceeded`
  while other accounts still hold up to two slabs each unspent.
- Start `sync:readSnapshot` without a page key. Each page scans up to
  32 objects, or about 4 MiB. Each non-null `nextId` is an opaque page key independent of
  the object UUID. Continue with that key as `afterId` and
  the original `snapshotCursor` as `floor`. If the floor changes, discard
  the partial result and restart. Stage all pages before replacing local
  state, then pull after the snapshot cursor. Each object carries
  `objectType`, `objectId`, `deleted` and ordered encrypted `layers`.
  The latest full state and the content winner stay inline. If
  `hasEarlier` is true, call `sync:earlier` with the same `floor` and
  `objectId`. Read eight layers at a time, passing each non-null `next`
  as `after`. Restart the snapshot on a floor change. Combine all layers
  by §8.1 before application. An encrypted update may own a field even
  after many subsequent updates. A full replacement fences superseded
  pages immediately. Retiring a deletion starts a new layer epoch, so
  even a move with a larger Lamport value cannot survive the deletion.
  Charge obsolete layers until the bounded sweep removes them. A
  compaction that supersedes layers schedules the sweep, and each
  sweep schedules another pass while work remains.
  Preserve the latest deletion candidate, including after compaction.
  Moves cannot defeat deletes. Closed device objects stay closed. A
  ruleset's authenticated revision orders its writes.

### 18.4 File publication

Use an account-scoped logical file ID, unique upload ID, purpose, generation,
expected byte length, ciphertext SHA-256 and expiry. Reserve capacity before
staging immutable encrypted bytes. Bound total size and chunk count. Repeating
the same chunk at the same offset is safe, conflicting bytes fail. An
interrupted upload stays private. Verify the entire length and digest before
atomically publishing the reference and converting its reservation to usage.
Recheck the grant and generation at commit. A retry for the same upload
returns the existing publication. An expired or cancelled upload cannot
publish. Release its reservation once and reclaim unreferenced bytes.

Serve through checked reads only. A missing, truncated or modified file
cannot replace good local state. Verify ciphertext integrity and the
authenticated content before applying it. A digest alone cannot authenticate
the sender. Deletion first hides the reference and reconciles quota, then
retries physical cleanup until complete. Never remove a still-referenced
version or reuse its ID. A database provider may commit bytes and reference
together. The same visibility rules apply.

#### Hosted file API

Hosted keeps restore points (§16) in Convex File Storage. Replication
snapshots stay rows (§18.3). Installed devices call these functions with the
§18.3 proof. Refusal of the proof returns null, or false for a boolean. No
reply carries a storage ID or URL, and the service checks the proof again on
every call, including each chunk.

| Function | Arguments | Result |
| --- | --- | --- |
| `points:begin` | Proof, `id` (UUIDv7), `kind`, `bookmarkCount`, `encryptionVersion: 1`, optional `codec`, `size` and lowercase hexadecimal `sha256` of the whole envelope | `{published, chunkBytes, missing}`: the chunk size this upload uses and the indexes still to send. A refusal (below). |
| `points:chunk` (action) | Proof, `id`, `index` and the chunk's `bytes` | `stored`, also for a repeat of the same bytes. `conflict` for other bytes at that index, `invalid` for a wrong length, `expired` without a live stage, `interrupted` when storage failed. `rate_limited` (§18.3). |
| `points:publish` (action) | Proof and `id` | `published`, also on a retry. `incomplete` while a chunk is missing or failed its check (begin again for the list), `corrupt` when the chunks do not add up to the declared digest (the stage is discarded), `expired`, `restore_point_limit`, `rate_limited` (§18.3). |
| `points:list` (query) | Proof | `points` newest first with §16.2 metadata (`id`, `deviceId`, `sizeBytes`, `kind`, `bookmarkCount`, `encryptionVersion`, `codec`, `pinned`, `createdAt`, `lastRestoredAt`), and `usedBytes`, `reservedBytes` and `limitBytes` of the restore point budget. |
| `points:read` (action) | Proof, `id` and `index` | `{bytes, chunks, size, sha256}` for one chunk. `missing` for an unknown point, `unavailable` when its bytes are gone or fail their recorded length and SHA-256. |
| `points:pin` | Proof, `id` and `pinned` | `accepted`, `missing` or `restore_point_pin_limit`. |
| `points:remove` | Proof and `id` | True, also when already gone. |
| `points:applied` | Proof, `id` and `mode` (`merge` or `exact`) | True. Sets `lastRestoredAt`. |
| `archive:read` (query) | Proof, `table` (`operations`, `snapshots` or `earlierLayers`) and `cursor` (null to start) | `{rows, cursor, done}`: retained log entries, snapshot objects or earlier layers of the whole account, whatever the device's collections. |

`points:begin` refuses with `invalid` for a malformed declaration,
`conflict` when the ID already holds a different point or another device's
upload, `rotation_required` while a removal awaits rotation,
`restore_point_recent` for a second `scheduled` point within 20 hours,
published or still uploading,
`restore_point_limit` when the point cannot fit even after evicting every
unpinned point, `upload_pending` when two uploads are already open or the
budget is held by open uploads, `storage_quota_exceeded` at the
deployment's capacity (with the §18.3 lease bound), and `rate_limited` as
in §18.3. A stage reserves its declared size for one hour. An
expired stage reserves nothing and cannot publish. Retry with the same `id`
to resume: `missing` lists what is left. A stage opened before a rotation is retired
and the same `id` starts over at the new generation. Publishing rechecks the grant and
generation and evicts the oldest unpinned points, automatic kinds before
manual, to make room. A reservation never evicts.

The restore point budget is separate from replication. Published and
reserved bytes, and bytes awaiting removal, count against the deployment's
global capacity shared with replication. Removal, eviction and retention
hide a point at once and release its account bytes. Its stored chunks go an
hour later, retried until gone. Unpinned points older than the retention
period are removed, never an account's newest. Deleting or revoking a device
keeps its points. Reset and deletion remove them.

A user export is the `inventory` reply and the account's name and picture for a
web session. An installed client adds `vault:state`, `points:list`, every chunk through `points:read`
and every page of `archive:read`, and decrypts locally. An export holds no
verifier, wrap or grant.

The custom server's restore points (§16) and snapshots (§10.3) are one-shot
uploads under these rules. The logical file is the point or snapshot. The
upload ID is an internal file ID that no client sees. With the `database`
provider the bytes commit in the row that references them. With a separate
store, the server commits a reservation, stages the bytes, then publishes
the reference and clears the reservation in one transaction. The
[file lifecycle fixture](testing.md#file-lifecycle-fixture) pins the results
a client and an operator can observe, for every provider.

### 18.5 Delivery and reconciliation

1. On connect, restart or reconnect, authenticate, establish the negotiated
   listener and pull **strictly after the last durably applied cursor**
   (initially zero). Cover the subscribe/read race by pulling again if a
   change arrives during catch-up. Drain bounded pages in ascending cursor
   order. Deduplicate by operation ID. Persist applied effects and cursor
   together or use a durable replay journal. Acknowledge only the contiguous
   processed prefix, monotonically and within the account head.
2. A WebSocket change frame or subscription head is a hint to repeat that
   pull. Hints can be lost, duplicated, coalesced, delayed or reordered.
   Neither a hint nor page receipt advances the cursor. An upload response
   does so only when its `serverCursor` is exactly the applied cursor plus
   the operations it accepted. Nothing else came between, so the client
   applies its own operations as that page instead of downloading them.
   Reconcile periodically while connected even if no hint arrives. Stop
   listeners and timers on disconnect, account switch, expiry or revocation.
   Ignore callbacks from earlier connections. Never poll before opt-in.
3. For a cursor below the retained floor or above the restored ceiling, use
   §10.3's consistent snapshot and its cursor. Authenticate and reconcile
   before replacing local state. Keep unconfirmed local edits aside, catch
   up from the snapshot cursor and rebase them against tombstones before
   sending. A stale local copy never becomes a new create on its own.
   Follow [encryption §5](encryption.md#5-missing-key--recovery) for custom
   corruption and unsupported versions, and §10 there for hosted records.
4. Apply §8's per-field ordering, atomic moves, delete precedence and explicit
   restore in both profiles. Arrival order and cursor never break a tie.
   Keep unresolved candidates for the user. Compact only behind a consistent
   snapshot and required active acknowledgements (§§9–11). Retain deletion
   evidence through the safety window, then require stale devices to
   reconcile a snapshot. Preserve object ownership and replay ceilings.
5. Only committed changes may cause a success hint. A sent link (§12.5)
   targets one authorized device. Return `delivered` for acceptance by its
   live channel and `waiting` when it has none (custom maps
   `delivered: true/false`). Never promise the link opened. Both profiles
   keep it until its device acknowledges it or 7 days pass, and hand it out
   again with each connection until then.

#### Hosted live delivery

Call `live:open` for a fresh `listener` on every connection. Subscribe to
`live:watch` with that listener before catch-up. The query returns only

| Field | Meaning |
| --- | --- |
| `head` | The newest change this device was told of. A change wakes only the other devices that selected its collection, and a change to tabs wakes none. Pull on every new value. |
| `tab` | The ID of a link that waits for this device, or null. Collect with `live:take` on the first value and on each new one. It stays after the link was collected. |
| `arrived` | The IDs of the last eight links from this device that their receivers collected. One update can add several. |
| `requests` | The IDs `vault:pending` would list. |
| `named` | Changes when another device joined, left or was renamed. Read the device list again, also after connecting. |
| `asked` | 0, or changes when someone looks at the account's devices. Renew at once, also when the first answer already has a value. |

Use one subscription, because the provider bills each update of each.
Tabs change with every page someone visits, and matter to the others only
while their list is open. Pull when the user opens a list of other devices'
tabs or the portal's Vault, after `asked` changes, and after a renewal.

The listener lease lasts 31 minutes from the last call that named the
applied `cursor`: `sync:append`, `sync:acknowledge` or `live:renew`. Call
`live:renew` 30 minutes after the last of them. It returns the account's
`head` and retained `floor`, or null
when the listener is gone. A head above `cursor` means changes no hint
announced, such as tabs or those to a collection this device did not select.
Pull them, so that its acknowledgement does not hold back compaction. The
grant can shorten the lease. End the local listener at expiry even
without a subscription update. On disconnect, unsubscribe and call
`live:close`. Links that wait outlive the listener. Always open anew before
accepting any further callbacks after transport loss.

A device that vanished without `live:close` counts as connected until its
lease ends. Whoever needs to know sooner asks. The portal calls
`live:look` when its page opens or becomes visible, and every 5 minutes
while it stays visible. That changes `asked` for each connected device, at
most every 30 seconds per account, and ends the listener of each one that
has not renewed within 5 seconds. A sender asks with `live:settle`.

`live:send` takes the target device ID as `target`, a fresh UUID `id`
and the §12.5 `envelope` with at most 8,192 ciphertext characters. Repeating
it with the same `id` keeps one link. It returns

- `denied` for a foreign, revoked or invalid target;
- `rotation_required` after a device removal and before rotation;
- `full` when 50 links wait for the target;
- `waiting` when the target has no listener;
- `delivered` when its listener was told.

A browser that vanished keeps its listener until the lease ends, so that
`delivered` does not prove receipt. Report the link as sent once the
sender's own `live:watch` names it in `arrived`. After 2 seconds without
that, call `live:settle` with the same `target` and `id`. It returns
`delivered` when the receiver took the link. Otherwise it ends the
receiver's listener and returns `waiting`. A receiver that was only slow
finds its listener gone, opens another and collects the link.

`live:take` with the current listener checks both grants and returns every
link that waits, oldest first, as `{id, fromDeviceId, envelope}`, or null
without a grant. Apply §12.5's receiver checks. A link comes again with the
next `live:take` until `live:acknowledge` with its `id` removes it. That
returns `acknowledged`, also for a link that is already gone, or null without a
grant. No link joins the replication log or snapshot.

#### Subscription lifetime and outcomes

Bind the listener, timers and in-flight reads to the selected service,
account, device and a fresh local connection identity. Check this identity
again before applying a result. Invalidate it before stopping a listener,
including when replacing it for the same device. A delayed callback from
an old listener must neither start a pull nor acknowledge a page. On an
account switch use the destination's own checkpoint. Discard uncommitted
pages on restart and resume from durable state.

| Event | Consumer action |
| --- | --- |
| Change or ruleset hint | Refetch the authenticated changes or assigned rulesets. Treat duplicate, older and larger cursors alike. A failed commit or duplicate write emits no change hint. |
| Sent link | Hand it only to the intended device. Map an offline or expired channel to `waiting`. Reject an unauthorized target before checking presence (custom keeps §12.5's HTTP errors). Drop callbacks from replaced listeners: the new listener gets the link again. |
| Pairing request changed | Refresh pending requests. After a lost approval response, reconcile the existing request. Only the matching requester may collect an unexpired approval once (§7.4 and encryption §10.1). Never infer approval from a hint or put the grant in a notification. |
| Grant revoked or expired | End delivery, discard buffered frames and stop polling. Ignore stale callbacks. Reauthenticate before subscribing again. Reject a revoked grant even on reconnect. |

These events add no activity log. The existing expiring pairing request
owns its result. Only durable data changes participate in cursor replay.
See the [portable traces](testing.md#portable-sync-vectors) for executable cases.

### 18.6 Switching services

Upgrading custom Sync preserves the installation and all §7 accounts.
Installing or upgrading a client, discovering a capability or signing into
a portal never initiates a transfer. Changing origin or profile creates a
separate local partition for keys, grants, IDs, cursors and pending queues.
Disconnect the old listener first. Require independent enrollment, explicit
selection of eligible collections, a local merge preview and confirmation
before copying any local content. Cancel leaves both sides unchanged.
Encrypt approved content afresh under the destination keys and allocate new
IDs. Never transfer accounts, credentials, history, wrapped keys, queues or
operator backups. Leave the source intact.
