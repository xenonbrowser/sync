# Xenon Sync Security Model

This document describes how Xenon Sync authenticates users and devices, what it
protects against, and where its limits are. The encryption design is in
[`encryption.md`](encryption.md); to report a vulnerability, see
[`SECURITY.md`](../SECURITY.md).

The sections below describe custom installations. For managed Sync use
the [hosted data inventory](encryption.md#104-hosted-data-inventory)
and [live delivery contract](protocol.md#hosted-live-delivery). A hosted
account session cannot read replicated content. The service verifies
device grants and envelope structure. Only a client with the appropriate
key can authenticate the contents. Expiry fences access to a live frame,
but physical cleanup and provider backup retention are separate.

## Overview and threat model

Xenon Sync assumes the network is hostile and that the **server may be curious
or compromised**. It does not assume the user's own browser profile is
compromised: an attacker who controls a signed-in device can do what that device
can do.

| Party | What they can do | What they cannot do |
|-------|------------------|---------------------|
| Network attacker | Nothing useful over HTTPS | Read or alter traffic, or learn credentials, when the deployment follows [`deployment.md`](deployment.md) |
| Server operator, or anyone with database or process access | See account metadata: email, device names and platform, the IP address and user agent of dashboard sessions, object types and IDs, operation types, timestamps, payload sizes and hourly history-visit counts ([`protocol.md`](protocol.md) §8.3.2). Withhold or delete data. Serve a modified dashboard (§10) | Read bookmark, history or tab content; forge content that was never encrypted under the account key; relabel or splice ciphertexts undetected ([`encryption.md`](encryption.md) §6) |
| Someone holding a database backup | The same metadata as above, plus each account's stored password hash and wrapped account key, which allow offline password guessing at the cost of the Argon2id parameters | Read synced data without the password |
| Anyone with an account on the server (anyone at all while registration is open, §11) | Read the server's backup status: whether backups are on, the schedule, and each backup file's name, size and time, and the row counts of recent runs (`docs/deployment.md`, "Seeing them in the dashboard") | Read the contents of a backup, or any other account's data or metadata |
| Someone who knows the account password | Decrypt everything and connect any device ([`encryption.md`](encryption.md) §3) | n/a |
| Someone with a stolen device access token | Act as that device on the sync API until it is revoked (§1.2): upload and download ciphertext, change sync settings, deny sign-in requests | Decrypt anything (the account key is stored apart from the token); approve a new browser, a dashboard sign-in or a password reset, since every approval needs a signature only a holder of the account key can make, bound to that one request ([`encryption.md`](encryption.md) §9.2); or reach account endpoints such as password change and deletion, which need a web session and the `authKey` |
| Someone with one connected browser holding the account key (an unlocked PC, or its profile and the password) | Approve requests as that browser, including adding a new browser, which shares the first one's enrolment root ([`encryption.md`](encryption.md) §9.4) | Reset the password with two-device approval: two approvers count only with different roots, or once both are 7 days older than the request, time for the owner to notice and revoke an unknown browser |

Everything the server is trusted with, and nothing more, is enforced on the
server side (§3). Known limits of this model are listed in §10.

## 1. Authentication Layers

```text
Account (email + Argon2id password, web session)
   -> Device (registered against an account, own identity)
      -> Device credentials (short-lived access token + rotating refresh token)
```

Account authentication (web UI) and device authentication (extension API /
WebSocket) are deliberately separate. The extension never uses the web
session cookie; it always authenticates with a device-bound bearer token.

### 1.1 Account authentication

- The server never receives the account password
  (`docs/encryption.md` §1-2): the client derives `authKey` from it
  client-side and sends that instead of the password in every request that
  would otherwise carry one (register, login, device registration, password
  change). This
  isn't just defense-in-depth — the server structurally cannot derive the
  E2E encryption key, since it never sees the password, the master key it
  derives, or the key-encryption key wrapping the account key.
- Limit: a hacked server can change the dashboard's login page to steal
  the password. See `docs/encryption.md` §8.
- `authKey` hashing: Argon2id. The hash is stored as a PHC string, which
  carries its own parameters (memory/time/parallelism), so the cost can be
  raised for new hashes without invalidating existing ones.
- Web session: HTTP-only, `Secure`, `SameSite=Lax` cookie carrying an opaque
  session identifier and an HMAC tag over it (§5); the session row is
  server-side state (`web_sessions`) so it can be revoked (§ "Active
  sessions" UI).
- A web session is that one cookie, valid for `WEB_SESSION_TTL_SECS`
  (14 days by default) from login. It has no refresh token and is never
  rotated or extended: when it expires, the user signs in again. Rotation
  applies only to device credentials (§1.2).
- A successful password change revokes every other active web session for
  the account in the same request (a stolen session cookie must not keep
  working after the password changes) — see `docs/encryption.md` §4.
- A login or device registration whose password check passed before a
  password change, and whose session or device would be written after it,
  is refused with `401`: the write requires the stored hash to still be the
  one that was checked.

### 1.2 Device registration and credentials

See `docs/protocol.md` §7. Device credentials:

- Access token: short-lived (default 15 minutes), JWT-like signed token
  containing `deviceId`, `userId`, `exp`, validated with a server-held
  signing key (HMAC-SHA256 minimum; server config may use a stronger key).
- Refresh token: opaque random value, stored server-side only as a hash
  (`device_credentials.credential_hash`), rotated on every use (old value
  invalidated the moment a new one is issued), bound to `deviceId`, never
  logged, revocable independently of the account.
- Refresh-token reuse: presenting a rotated-out refresh token again more than
  30 seconds after its rotation is treated as theft. The device is revoked and
  `refresh_token_reuse_detected` is written. Within those 30 seconds the reuse
  is answered `401` without revoking anything, since a client whose rotation
  response was lost retries with the old token. Because a second holder of
  the token who refreshed first looks the same, every such reuse writes
  `refresh_token_reused_in_grace` with the device.
- Device revocation immediately invalidates all outstanding access/refresh
  tokens for that device. Each request checks the device grant, which may
  be cached. A nonempty sync upload also locks and rechecks the active
  device in the append transaction. Revocation can be done from the dashboard
  (`POST /devices/:id/revoke`, session plus CSRF token) or by the device
  itself (`POST /devices/self/revoke`, authenticated with its own bearer
  token), which is what the extension's Disconnect does, so a disconnected
  device doesn't linger on the account. Both paths and revocation after
  refresh-token reuse revoke the device and its credentials and remove
  ruleset assignments in one transaction. After commit the server updates
  the revocation cache and closes the device's WebSocket.

### 1.3 WebSocket authentication

The WebSocket endpoint requires the device access token, sent as the first
frame after connect (not in the URL query string, to avoid it landing in
proxy/access logs). Unauthenticated connections are closed immediately.
Reconnection re-authenticates from scratch; WebSocket state is never used to
authenticate a subsequent HTTP call.

## 2. CSRF and Web UI

The web UI's state-changing requests are protected by:

- `SameSite=Lax` on the session cookie (blocks cross-site form/script
  submission from third-party origins in the common case), plus
- a double-submit CSRF token: a `xenonsync_csrf` cookie (readable by the
  dashboard's JavaScript, `Secure`, `SameSite=Lax`) whose value must be
  echoed in an `X-CSRF-Token` header on every mutating web-session-
  authenticated request (logout, password change, session and device
  revocation, device rename, sync settings, account deletion). The server
  compares the cookie and the header; a missing or mismatched header is `403`.

There is **no** `Origin`/`Referer` validation on mutating requests. CSRF
protection is exactly the two layers above. Cross-origin browser requests are
additionally constrained by the CORS allowlist (§4), which governs what a
foreign origin can read, not what the server will accept.

Four sync routes also accept the web session, all under `/api/xenon/v1/sync`:

| Route | Dashboard use | CSRF token |
|-------|---------------|------------|
| `GET /snapshot` | The read-only Vault page; the body is ciphertext | Not needed |
| `GET /stats` | Storage usage and counts | Not needed |
| `GET /settings` | Sync settings | Not needed |
| `PATCH /settings` | Changing sync settings, such as history retention | Required; without it the request is `403` |

A session cannot call `/sync/changes` (it writes the device's cursor) or
`/sync/operations`, which still need a device credential, and a session call
does not touch any device's `last_seen_at`. A device token is not needed or
created for the web.

Device-credential-authenticated API calls (the extension's sync traffic) are
bearer-token authenticated, not cookie-authenticated, and are therefore not
subject to CSRF in the browser-cookie sense: a malicious page cannot make a
browser attach an `Authorization` header it doesn't have.

## 3. Trust Boundary — Never Trust the Client

The server never trusts, from client input:

- `user_id` (always derived from the authenticated session/token)
- `deviceId` inside an operation body (always derived from the authenticated
  device credential; any client-sent value is ignored/overwritten)
- claims of authorization/ownership over an object (`objectId` ownership is
  checked against prior operations recorded for that user)
- `serverCursor` (always server-assigned, never accepted from the client)

All authorization checks happen server-side, on every request, not only at
token issuance.

## 4. Transport and Headers

- HTTPS is mandatory in production (enforced by the reverse proxy; the
  server itself may run plain HTTP behind a trusted proxy in Docker Compose
  but documents this clearly in `docs/deployment.md`). Session cookies are
  `Secure`, so the dashboard cannot hold a session over plain HTTP (loopback
  excepted), and the extension refuses a non-`https://` Server URL other than
  loopback. The dashboard shows a warning banner when it is loaded over HTTP
  from a non-loopback host.
- The `web` image (nginx) sets these headers on every response it serves,
  from a single snippet (`web/security-headers.conf`) that is included in the
  server block and in every location that sets its own `add_header` (nginx
  does not inherit `add_header` into a location that sets its own, so each
  such location has to include the snippet):
  - `Content-Security-Policy: default-src 'self'; script-src 'self';
    style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src
    'self'; object-src 'none'; base-uri 'self'; form-action 'self';
    frame-ancestors 'none'`. The built dashboard has no inline script or
    style, no `eval`, and calls only same-origin `/api`, so nothing needs
    loosening. If you build the web image with `VITE_API_BASE_URL` pointing at
    another origin, add that origin to `connect-src`.
  - `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
    `Referrer-Policy: same-origin`, and a `Permissions-Policy` that denies
    camera, microphone, geolocation and the other powerful features the
    dashboard never uses.
  - `Strict-Transport-Security: max-age=31536000`, **only when the request
    carries `X-Forwarded-Proto: https`**. The container itself only ever sees
    plain HTTP behind your TLS terminator, so it cannot know the client's scheme
    on its own; your proxy must pass the header (Caddy does by default; with
    nginx, set `proxy_set_header X-Forwarded-Proto $scheme;`). Without it, set HSTS at the proxy instead. No
    `includeSubDomains` or `preload` is sent: those are the domain owner's
    call.
  - `index.html` is served with `Cache-Control: no-cache` so a deploy is
    picked up on the next load; hashed `/assets/*` are cached immutably.
- The `web` image's nginx (`web/nginx.conf`) buffers a request body before
  proxying it, so it accepts at most 2 MB, the server's default body limit.
  Only the two upload routes, `/sync/operations` and `POST /restore-points`,
  accept more, each exactly its own server-side limit; those still buffer up to
  that limit before the server authenticates the request. nginx leaves API
  responses uncompressed, so the server alone decides what is compressed
  (never the responses that carry the CSRF token), compresses only the
  dashboard's static files, and does not send its version in `Server`.
- CORS: explicit allowlist of the configured web-app origin(s); no wildcard
  `*` when credentials are involved.

## 5. Rate Limiting

The limits are fixed constants in `server/src/middleware/rate_limit.rs`
(there are no environment variables for them). They cover:

```text
login, registration, token refresh, device registration,
account deletion, password change, password recovery,
recovery-code regeneration,
login-with-device requests and polling, sync upload, sync download,
restore point upload, download, listing and changes,
sending a tab to a device,
rulesets (dashboard reads and writes, a device's own read),
WebSocket connection attempts
```

Per-client limits key on the client IP. Behind a proxy (`BEHIND_PROXY=true`)
that is the rightmost `X-Forwarded-For` entry, the one the proxy next to the
server appended, or the entry `TRUSTED_PROXY_HOPS` from the right when several
proxies append (`docs/deployment.md`). `X-Real-IP` and entries further left
can come from the client and are ignored. An IPv4-mapped IPv6 address counts
as its IPv4 address; other IPv6 addresses are grouped by /64. Per-account
limits (login, prelogin, device registration by email) additionally throttle
guessing spread across many IPs. Account deletion is limited to 5 attempts a
minute per account and is keyed by account, not by the login buckets, so
failed deletes can't lock the owner out of signing in. Password recovery
(`/auth/recover/*`) has its own per-IP and per-email buckets of 10 a minute.
Creating a login-with-device request is limited to 3 per 10 minutes per
email, which also caps how many approval prompts anyone can push to an
account's extensions.

Session cookies have no rate limit, so a valid session is never refused
because others sent unknown cookies from its address. A session cookie is
`<id>.<tag>`: a random id and the base64url HMAC-SHA256 of it under a subkey
of `JWT_SIGNING_KEY` (label `xenonsync-web-session-mac-v1`). A cookie whose
tag does not verify gets `401` before any database lookup or cache entry, so
forged cookies cost no database work. A valid tag only proves this server
minted the cookie; the session is still looked up. A cookie the server minted
whose session has ended (logged out, revoked or expired) still costs a
lookup, at most one every 30 seconds per cookie: the miss is cached as a
tombstone for that long. Each such cookie takes a successful sign-in to mint,
which the login limits above bound. See §10.

The limiter keeps at most 25,000 keys in each of three tables: client IPs
and presented tokens, per-account email keys, and signed-in users and
devices. When a table is full, a new key takes the slot of an idle key or of
the least recently used one, so a flood of new keys never locks anyone out.
An evicted key only gets its full allowance back; a key that has spent its
allowance and is still held stays limited. The email keys have their own
table so a flood of IP or token keys can't evict them and reset an account's
limit.

Sending a tab to another device (`docs/protocol.md` §12.5) is limited to 30 a
minute per sending device, and the receiving extension opens at most 10 a
minute whatever arrives, so one compromised device cannot flood another's
browser with tabs.

Sync upload/download limits are set high enough to accommodate normal
bursty browser activity (e.g. importing many bookmarks) without making
ordinary use unreliable — burst allowance plus a sustained rate, not a hard
per-minute cap tuned for login-sized traffic.

## 6. Input Validation and Limits

- All request bodies are schema-validated (`serde` deny-unknown-fields is
  intentionally *not* used for forward-compatible optional fields per the
  protocol compatibility rules, but required fields and types are strictly
  checked).
- Explicit size limits: max request body size, max operations per upload
  batch, max payload size per operation.
- Upload admission: the two large upload routes (`/sync/operations` and the
  restore-point upload) read at most 16 and 4 bodies at once, which caps the
  memory their bodies take. A request holds its slot while its body arrives,
  so each route first authenticates the device, then lets one account have
  at most 2 uploads in flight (further uploads from that account wait), and
  only then takes a global slot. A body that sends nothing for 15 seconds
  ends with `408` and frees both. One account therefore cannot hold every
  slot by stalling its bodies, even behind a proxy that streams request
  bodies instead of buffering them. What remains: several accounts acting
  together can still fill the slots, two each. Closing registration once
  your accounts exist (`ALLOW_REGISTRATION=false`) limits that to people who
  already have an account.
- Key material the clients depend on is shape-checked on every route that
  stores it (register, password change, recovery, recovery-code
  regeneration): `kdfSalt` must be 16 bytes of base64url, `kdfParams` exactly
  `{ m, t, p }` within the bounds the clients accept, and wrapped keys are
  length-capped. Emails over 320 bytes are refused before they are used as a
  rate-limit key or looked up.
- Restore points (`docs/protocol.md` §16): a point's envelope is capped at
  `RESTORE_POINT_MAX_BYTES` (32 MiB by default) and its upload route has its own
  body limit and the upload admission above. Per account the server also caps the
  number of points, their total bytes and the number pinned
  (`RESTORE_POINT_MAX_PER_ACCOUNT`, `RESTORE_POINT_MAX_ACCOUNT_BYTES`,
  `RESTORE_POINT_MAX_PINNED`); these are separate from
  `MAX_ACCOUNT_STORAGE_BYTES`, so a full restore point budget never blocks
  sync. A web session can list, pin and delete points but cannot download one.
  Another account's point is `404`.
- Request data always reaches SQL as a bound parameter, through `sqlx`'s
  compile-time-checked macros or its runtime `query` functions; no handler
  builds SQL from request input. Only the operator tooling for backup,
  restore and database migration formats statements (in
  `server/src/database/`: `migrate.rs`, `postgres/restore.rs`,
  `postgres/script.rs` and `sqlite/dump.rs`), and only from constants and
  identifiers validated against the database catalog.

## 7. Logging and Auditing

- `audit_logs` records security-relevant events: login, logout, password
  change, device registration, device revocation (`device_revoked`,
  `device_self_revoked`, `refresh_token_reuse_detected`), refresh-token reuse
  inside the grace window (`refresh_token_reused_in_grace`, §1.2), credential rotation,
  account deletion (`account_deleted`, `account_delete_failed`,
  `account_deleted_by_operator`), password recovery (`password_recovered`,
  `password_recovery_failed`, `recovery_code_regenerated`,
  `recovery_code_regenerate_failed`), login with device
  (`auth_request_created`, `auth_request_approved`, `auth_request_denied`,
  `login_with_device_succeeded`), two-device password reset
  (`password_reset_first_approval`, `password_reset_second_approval`,
  `password_reset_approval_refused`, `password_reset_by_devices`), restore points
  (`restore_point_pinned`, `restore_point_unpinned`, `restore_point_deleted`,
  `restore_point_applied`), rulesets (`ruleset_created`, `ruleset_updated`,
  `ruleset_assigned`, `ruleset_deleted`), settings changes. Rows reference the account and device with `ON DELETE SET NULL`,
  so the trail survives an account's deletion with the identifiers removed.
- No secrets (passwords, tokens, key material, decrypted payloads) are ever
  written to logs. Structured logging (`tracing`) uses explicit field
  allowlists for anything derived from user input.

## 8. Release Pipeline

`.github/workflows/release.yml` builds the server and web images and the browser
extension, and has `extension-stores.yml` submit the extension (the procedure and one-time setup are in
[`releasing.md`](releasing.md)). Because a Web Store update reaches every
installed copy, the pipeline is set up so that no single compromised step can
ship one:

- The extension build runs with read-only repository access and stops when a
  package asks for a permission that `extension/store/listing.json` does not
  explain, names an unknown address or does not rebuild from its source archive.
  The final job tags the verified commit and attaches those packages to the GitHub release.
- One job per store holds that store's credentials, from the protected
  `chrome-web-store` or `firefox-amo` GitHub environment: a required reviewer
  approves each run, and only `main` can use it. The job checks nothing out and
  installs nothing, so no code of the repository or its dependencies runs beside
  the credentials. It sends only packages whose SHA-256 the release's JSON file
  has, only for a stable version, and only while `STORE_SUBMISSIONS` is `enabled`
  in that environment. The settings are in
  [`releasing.md`](releasing.md#set-up-a-store). Keep no repository-level copies.
- Chrome's job signs in as a service account. A run that only looks a version up
  asks Google for read-only access.
- Chrome gets each version as `STAGED_PUBLISH`: after the store approves it, it
  must be released with the Publish button in the Web Store developer dashboard.
  Firefox Add-ons has no such step, and publishes what it approves.
- Releases are serialized. Pull request CI runs independently.

## 9. Non-Goals

The following are explicitly out of scope and must never be handled by
Xenon Sync:

```text
passwords, passkeys, cookies, auth/session tokens (of *other* sites),
payment credentials, browser cache, downloads, temporary browser files
```

Password management should be handled by a dedicated password manager
(such as Vaultwarden or Bitwarden); Xenon Sync does not manage browser passwords.

## 10. Known Limitations

Deliberate, documented trade-offs. They are listed here so nobody has to
discover them:

- **The dashboard's password prompt trusts the server's JavaScript.** The
  password is typed into code served by the same server the encryption design
  otherwise treats as untrusted. A malicious operator can serve modified
  JavaScript and capture it. This is inherent to browser-based end-to-end
  encryption; the strict CSP (§4) limits what injected third-party content can
  do but cannot help against the origin itself. If you don't operate the
  server yourself, you are trusting its operator with this prompt. The same
  holds for the Vault page: it decrypts your bookmarks, history and open tabs
  in the page, so modified JavaScript could read them, not only the password.
  The extension, which is installed from the Web Store and not served by the
  server, is not exposed to this. The Vault keeps the account key and the
  plaintext in memory only (no `localStorage`, `sessionStorage`, IndexedDB,
  cache or service worker), drops them after 5 minutes without input, on
  logout and on reload, and links only `http:`, `https:` and `ftp:` addresses.
- **A hostile server can withhold rulesets.** It can serve a device none, or
  unassign it, so the device syncs more than you asked (rulesets are
  `docs/protocol.md` §17). It cannot read them, forge one, put one under another
  id, or roll a device back to an older revision it has already seen (the
  revision is authenticated and a device never accepts a lower one), but a device
  that has never fetched its rulesets applies none, and rules only stop future
  data: nothing already uploaded is removed. Extensions older than the first
  release with rulesets ignore them.
- **A hostile server can withhold or delete data.** It controls the operation
  log, so it can drop operations or serve incomplete history. What it cannot do
  is read the data, forge content that was never encrypted under the account
  key, or relabel or splice ciphertexts: those are authenticated
  (`docs/encryption.md` §6).
- **Secrets on the device are only as safe as the browser profile.** The account
  key and refresh token are encrypted at rest in the extension's IndexedDB with a
  non-extractable key (§13), so reading the profile's files directly does not
  reveal them. Code running inside the extension, or someone using the unlocked
  browser, can still use them; there is no OS keychain to do better.
- **The recovery code is as powerful as the password.** Anyone with the code
  and the email can set a new password and decrypt the account's data
  (`docs/encryption.md` §9.1). Each code works once and can be replaced from
  the Security page, but nothing can stop its holder before that. Without
  the password or the code, an account's data can't be recovered by anyone;
  the operator can only delete it (§11).
- **Login with device relies on the user comparing the phrase.** Approving a
  new browser hands it the account key. The fingerprint phrase stops a hostile
  server from swapping the requester's key, or a stranger from getting a
  look-alike request approved. The key check phrase, derived from the account
  key and shown on both screens, stops a hostile server from approving with a
  key of its own (`docs/encryption.md` §9.2); confirming either phrase
  without comparing it gives that protection up.
- **Per-account rate limits can be used to lock out a specific account.**
  More than ten login attempts a minute against one email, from anyone, get
  that email's logins throttled for a while. The alternative (no per-account limit) lets
  password guessing spread across many IPs go unthrottled.
- **Registration reveals whether an email has an account.** `POST /auth/register`
  answers `400` for an email that is already registered. The server sends no
  email, so it has no way to answer the same in both cases. Close
  registration once your accounts exist (`ALLOW_REGISTRATION=false`, §11);
  the endpoint then answers `403` for every email before looking one up.
- **Ended sessions still cost a lookup.** A cookie this server minted keeps a
  valid tag after its session is logged out, revoked or expired, so replaying
  it costs a database lookup at most once every 30 seconds (the cached miss).
  Nothing else limits these lookups; the sign-in rate limits bound how many
  such cookies anyone can collect (§5). Forged cookies cost nothing.
- **Per-IP rate limits depend on a correctly configured proxy chain.** With the
  default trusted-proxy CIDRs (all private ranges), a client that reaches `web`
  from a private address, such as through Docker's userland proxy, rootless
  Docker or IPv6 NAT, can set `X-Forwarded-For` and pick its own rate-limit key.
  Narrow `WEB_TRUSTED_PROXY_CIDRS` as described in `docs/deployment.md`.

## 11. Account and Device Lifecycle

### Registration switch

`ALLOW_REGISTRATION` (default `true`) controls `POST /auth/register`. When it is
`false` the endpoint returns `403` with error code `registration_disabled`
after rate limiting and before any validation or Argon2 work, and
`GET /version` reports `registrationEnabled: false`. Existing accounts, logins
and devices are untouched. Every account is also capped at
`MAX_ACCOUNT_STORAGE_BYTES` of stored sync data, operations and snapshot
(default 5 GiB). On an internet-reachable instance, close registration once
your accounts exist.

### Account deletion

`DELETE /auth/account` (dashboard: Security, Danger zone) requires a valid
session with the CSRF token **and** the account's current `authKey` in the
body, so a stolen session cookie alone is not enough. A wrong key is `401`,
audited as `account_delete_failed`, and nothing is deleted. On success, in one
transaction the server locks the user row, records `account_deleted`, and
deletes it; every other table (devices and their credentials, sync operations,
objects, snapshots, tombstones, settings, statistics, sessions) is removed by
`ON DELETE CASCADE`, while audit rows are kept with their user and device
columns nulled. Locking the row first means a login or device registration
racing the delete either completes before it (and is deleted) or fails.

The server then purges what the database cascade can't reach: tombstones in
the web-session cache for every session of the account, revocation tombstones
for its devices, their WebSocket connections, and their per-device upload and
last-seen state. Both cookies are cleared in the response. The old session
cookie and every device token stop working immediately, not after the
30-second cache window. Backups taken earlier still contain the data until they
are rotated out; see `docs/deployment.md`.

### Password recovery

`POST /auth/recover/prepare` and `/auth/recover/complete` reset a forgotten
password with the recovery code (`docs/encryption.md` §9.1). The server
stores only the SHA-256 of the code's `recoveryAuthKey` and compares in
constant time; an unknown email and a wrong code get the same `401`, and a
failure on a real account is audited as `password_recovery_failed`. A
completed reset swaps the password fields and the recovery code in one
transaction, matching on the old code's hash so a code can't be used twice,
revokes every web session, and is audited as `password_recovered`. Device
credentials keep working, as after a password change.

`PATCH /auth/recovery-code` replaces the code from a signed-in dashboard and
needs the current `authKey` as well as the session and CSRF token, like
account deletion.

### Login with device

`POST /auth/requests` and `/auth/requests/{id}/poll` let a dashboard or a
new extension sign in once a connected extension approves
(`docs/encryption.md` §9.2). The requester's secret is stored only as a
SHA-256 hash; a wrong secret reads as `pending`, never as an error, and an
unknown email gets a normal-looking request that is never stored. Only an
active device of the same account can list or answer a request. An approval
is collected once, in a transaction that also registers the device, so
hitting the device cap leaves it collectable. A dashboard approval carries no
key material. Expired requests are deleted by housekeeping.

### Operator account delete

`xenon-sync-server delete-account <email>`, run on the server host, deletes an
account without its password: the way back for an owner who lost both the
password and the recovery code. It asks for confirmation, uses the same
transaction as `DELETE /auth/account`, and records
`account_deleted_by_operator`. The server sends no email, so the operator
must check who's asking before running it. As a separate process it can't
purge the running server's caches, so the account's sessions and device
tokens keep working for up to 30 seconds afterwards.

### Device self-revocation

`POST /devices/self/revoke`, authenticated with the device's bearer token,
revokes that device and all its credentials in one transaction, then updates
the revocation cache, closes the device's WebSocket and writes
`device_self_revoked`. It returns `204`; any later request with that device's
tokens is `401`.

## 12. Software Supply Chain and Releases

- Dependencies are locked (`Cargo.lock`, `pnpm-lock.yaml`; CI builds with
  `--locked` and `pnpm install --frozen-lockfile`) and audited on every CI
  run, whatever the change touches: every pull request and every push to
  `main`. `cargo audit` scans every crate in `server/Cargo.lock` and
  `pnpm audit --audit-level moderate` every npm dependency, development
  dependencies included. Any vulnerability advisory fails `cargo audit`; a
  moderate, high or critical one fails `pnpm audit`, and a low one is
  reported. Neither audit has an ignore list. An "unmaintained" or "yanked"
  warning fails nothing: `cargo audit` reports it in the job log, and it is
  reviewed and replaced when a maintained release exists. `chrono` and
  `basic-toml` carry such warnings today.
- Between changes, Dependabot alerts check `server/Cargo.lock` and
  `pnpm-lock.yaml` on `main` whenever an advisory is published, and
  Dependabot security updates open a pull request with the fix. Both are
  repository settings. That pull request passes the same CI as any other.
- Dependabot version updates (`.github/dependabot.yml`) propose weekly
  updates for the pnpm workspace, the server's Cargo lockfile, both
  Dockerfiles' base-image
  digests, the Compose images and the pinned GitHub Actions; each update
  arrives as a pull request and passes the same CI before it merges.
  `@xenonbrowser/design` is pinned to a release's source commit instead, and
  `pnpm --dir web run design:update` proposes its updates after checking the
  release, the pin and the lockfile against each other (CONTRIBUTING.md,
  "Design updates").
- The release workflow runs the same checks first, and nothing is tagged,
  pushed or published until they pass. Every third-party GitHub Action is
  pinned to a full commit SHA, none runs in a job that can write to the
  repository, and no workflow expression is interpolated into a shell script:
  a `run:` step reads a value such as a step output only from `env:`. Every
  checkout sets `persist-credentials: false`, so no later step in its job
  can push with the workflow token.
- The Chrome Web Store publish is a separate job in a protected
  `chrome-web-store` environment (required reviewers recommended). It receives
  the already-built zip and installs and builds nothing, so no package install
  script runs next to the publishing secrets. Setup steps are in
  `docs/releasing.md`.
- `react-router-dom` is on 7.x, which carries the fix for the open-redirect
  advisory GHSA-wrjc-x8rr-h8h6.
- Every build ships the licenses of the third-party code in it
  (`THIRD_PARTY_LICENSES.txt`). The server image build fails when a compiled
  crate is under a license missing from the allowlist in `server/about.toml`.

## 13. Browser Extension Surface

The extension holds the account key and can read bookmarks, history and tabs, so
its attack surface is kept small.

| Permission | Used for |
|------------|----------|
| `bookmarks`, `history`, `tabs` | Reading and applying the data that is synced |
| `storage`, `unlimitedStorage` | Settings, the sync queue and the local cache (IndexedDB, `chrome.storage`) |
| `alarms` | Periodic background sync |
| `contextMenus` | The "Send to device" right-click menu (`docs/protocol.md` §12.5) |
| `favicon` (Chromium) | Site icons for the Xenon Account portal's unlocked Vault, out of the browser's own store |
| `notifications` (optional) | A toast when a tab is sent or arrives, only if you turn it on |
| `tabGroups` (optional) | Tab group sync, requested only if you enable it |
| Host access (optional) | Requested at connect time for the exact server origin and its `wss://` counterpart. Access to all sites is requested only for the Xenon Account portal's dead link check, after the person agrees in the extension's own window, and given back when the check ends |

Not requested: `cookies`, `webRequest`, `scripting`, `debugger`, `downloads`,
`management`, `nativeMessaging` or clipboard access. The manifest declares no
content scripts, no `externally_connectable` and no `web_accessible_resources`,
so web pages and other extensions have no channel to it. It cannot be enabled in
incognito windows (`"incognito": "not_allowed"`), and its extension-page CSP is
`script-src 'self'; object-src 'self'`.

Controls in the code:

- **Server URL.** `https://` is required; plain `http://` is accepted only for
  `localhost`, `127.0.0.1` and `[::1]`, since anything else would expose the
  `authKey` and device tokens to the network.
- **Message handling.** The background worker answers `untrusted_sender` and does
  nothing for any message whose sender is not the extension itself.
- **Secrets at rest.** The account key and refresh token are wrapped with a
  non-extractable AES-GCM `CryptoKey` before they are written to IndexedDB. The
  password typed during setup is kept only in `chrome.storage.session`, which is
  memory-only and cleared when the browser exits, never on disk. The residual
  risk is in §10.
- **Synced URLs.** Tab and bookmark URLs received from other devices are applied
  only if they use `http:` or `https:`, so a peer or a hostile server cannot
  plant a `javascript:` bookmarklet or another script-running scheme.
- **Sent links.** A link sent by another device is opened only if its envelope
  decrypts under an AAD naming this device and the sender (so the server cannot
  redirect, relabel or replay it as a sync operation), its id is new, it is less
  than 7 days old and its URL is `http:` or `https:`. The sender removes a user
  name and password from the URL. The server keeps only ciphertext, for at most 7
  days, and cannot read the URL or title.
- **Server-supplied parameters.** The client rejects out-of-range key-derivation
  parameters and salts before deriving anything (`docs/encryption.md` §2), and
  halts rather than skips data in an envelope version it does not understand
  (`docs/encryption.md` §5).
- **Disconnect.** Disconnecting revokes the device on the server (§11) before
  wiping the local record.
