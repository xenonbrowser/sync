# Installing Xenon Sync

This is the guide to running your own Xenon Sync server. It takes four
steps: run the server, create your account, install the extension, and
connect your browser.

## Managed or self-hosted

Xenon Sync has two profiles behind one protocol
([compatibility matrix](architecture.md#profile-capabilities)). A browser
connects to one of them, chosen by its user, and never moves data between
them on its own ([protocol §18.6](protocol.md#186-switching-services)).

| | Self-hosted (this guide) | Managed Xenon Account |
| --- | --- | --- |
| Who runs it | You, on your own server | The Xenon project. Not open for public registration yet |
| Sign-in | Email and password, recovery code | Passkey, Apple, Google or GitHub, and an email code for an address you add. A recovery kit opens your data |
| Synced data | Bookmarks, history, tabs, tab groups, rulesets, restore points, sent links | Bookmarks, tabs, tab groups, restore points, sent links. No history or rulesets |
| Where data lives | Your PostgreSQL or SQLite database and file store | Convex, with restore points in Convex File Storage |
| Backups | Yours to take, copy and restore | Daily, including encrypted files, kept 7 days |
| Analytics | None | Aggregate daily totals to PostHog ([details](analytics.md)) |
| Other services | None | Convex, Vercel (account portal), Resend (email codes), PostHog |

Either way your data is encrypted on your devices and the server stores
only ciphertext ([privacy](../PRIVACY.md)). A self-hosted server needs no
Xenon account, and never contacts the managed service, Convex, Vercel,
Resend or PostHog: it runs with no internet access beyond what your users
need to reach it.

## Requirements

- A host with persistent local disk for the database and files. One server
  process per installation: replicas, network shares and container
  filesystems that disappear on recreation are unsupported.
- [Docker Engine](https://docs.docker.com/engine/install/) with the Compose
  v2 plugin, or for [option E](#e-without-docker) a stable Rust toolchain,
  the Node.js major in `.node-version` and SQLite or PostgreSQL 16.
- A domain name and a TLS proxy for use from any other machine.
- A browser: Chromium 120 or newer, or Firefox 159 or newer on a computer. See
  the [tested ones](browsers.md).

## 1. Run the server

You need [Docker](https://docs.docker.com/engine/install/) with the Compose
plugin for options A to C (option E needs no Docker). Pick the deployment
that suits you:

| Option | Best for | Needs |
|--------|----------|-------|
| [Quick start: one container](#quick-start-one-container-with-sqlite) | Trying it, or one server for a few people | Docker, a repo checkout |
| [A. Docker Compose, prebuilt images](#a-docker-compose-with-prebuilt-images-recommended) | Most self-hosters | Docker |
| [B. Docker Compose, build from source](#b-docker-compose-built-from-source) | Trying local changes, auditing what you run | Docker, a repo checkout |
| [C. Portainer or another stack UI](#c-portainer-or-another-stack-ui) | Managing containers through a UI, no checkout on the host | Docker, Portainer |
| [D. Behind a reverse proxy with HTTPS](#d-reverse-proxy-with-https) | Any use from another machine | A domain name, a TLS proxy |
| [E. Without Docker](#e-without-docker) | Bare-metal or VM installs | Rust, Node.js, SQLite or PostgreSQL 16 |
| [F. Local trial on `localhost`](#f-local-trial-on-localhost) | Looking around before committing | Docker |

**HTTPS is required for anything but `localhost`.** The dashboard's session
cookies are marked `Secure`, so a browser won't keep you signed in over plain
HTTP, and the extension refuses a Server URL that isn't `https://` (only
`localhost`, `127.0.0.1` and `[::1]` may use `http://`). Options A to C start
an HTTP server on port 5173; put a TLS-terminating proxy in front of it
(option D) before using it from another machine.

### Quick start: one container with SQLite

One container serves the dashboard, the API and its WebSocket from one
origin. It keeps its SQLite database, encrypted files, keys and backups in one
volume and needs no other database or service. An existing Compose
installation keeps PostgreSQL: this image refuses another database, and
neither installation converts the other's data. For more concurrency, use
PostgreSQL ([SQLite limits](deployment.md#sqlite)).

Build the image and start it from a checkout:

```bash
git clone https://github.com/xenonbrowser/sync.git xenon-sync
cd xenon-sync
docker buildx bake
docker compose -f docker-compose.standalone.yml up -d
```

The first start on the empty `xenon-sync-data` volume creates the database,
a signing key and a backup key in it. `docker compose -f docker-compose.standalone.yml ps`
shows the container `healthy` once `/readyz` answers. Open
`http://localhost:8080`, register, save the recovery code, then connect the
extension with `http://localhost:8080` as its Server URL.

Close registration once your accounts exist. Put the setting in a `.env` file
beside the Compose file, so every later `up` keeps it:

```bash
echo ALLOW_REGISTRATION=false >> .env
docker compose -f docker-compose.standalone.yml up -d
curl -s http://localhost:8080/api/xenon/v1/version   # "registrationEnabled":false
```

Other [server settings](deployment.md#configuration-reference) go in the
service's `environment:` list. The image fixes the database, file store and
backup paths inside `/data`.

**HTTPS.** The port is published on `127.0.0.1` only. Put a TLS-terminating
proxy on the same host in front of it, and use its `https://` origin in the
dashboard and as the extension's Server URL. [Caddy](https://caddyserver.com/)
forwards WebSockets, the client address and the scheme by default:

```caddyfile
sync.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

The server rate-limits each client by the rightmost `X-Forwarded-For` entry,
the address the proxy appended, and ignores `X-Real-IP`, so a client cannot
pick its own address. With a CDN in front of Caddy, have Caddy keep the CDN's
`X-Forwarded-For` by listing the CDN's address ranges in its global options,
then set `TRUSTED_PROXY_HOPS: "2"` in `environment:`:

```caddyfile
{
    servers {
        trusted_proxies static 192.0.2.0/24 # your CDN's published ranges
    }
}
```

A proxy in a container on the Compose network uses `xenon-sync:8080` instead.
For nginx, use the [option D](#d-reverse-proxy-with-https) block with
`proxy_pass http://127.0.0.1:8080;`. The server sends the dashboard's security
headers itself, and HSTS when the proxy reports HTTPS.

**Keys.** `/data/secrets` holds the signing and backup keys. Copy them
somewhere safe, apart from the backups. A restore needs both:

```bash
docker compose -f docker-compose.standalone.yml cp xenon-sync:/data/secrets ./xenon-sync-keys
```

The container refuses to start, and says why, rather than create a key or a
database when:

- no volume is mounted at `/data`, or it is not writable by uid 10001, or
  other users can read it
- the volume holds other files but no database (a failed first start leaves
  one: empty it and start again)
- a key file of an existing installation is missing (restore it from your
  copy), or `JWT_SIGNING_KEY` or `BACKUP_ENCRYPTION_KEY` is set to another value
- `DATABASE_URL` names another database

**Backups.** A complete backup is the database backup and the encrypted files
in `/data/files`, taken in that order with the server stopped
([why](deployment.md#backups-when-files-are-kept-outside-the-database)).
Copy both off the host:

```bash
docker compose -f docker-compose.standalone.yml stop
docker compose -f docker-compose.standalone.yml run --rm xenon-sync backup-now
mkdir -p xenon-sync-backup
docker compose -f docker-compose.standalone.yml cp xenon-sync:/data/backups xenon-sync-backup/
docker compose -f docker-compose.standalone.yml cp xenon-sync:/data/files xenon-sync-backup/
docker compose -f docker-compose.standalone.yml up -d
```

The server also writes a database backup to `/data/backups` every day at
03:00 UTC and keeps the newest 7. Those hold the database only.

**Restore into a fresh volume**, on a new host or after losing the volume.
Use the release that wrote the backup, and keep the installation offline
until it is done. Add a recovery record, `xenon-sync-backup/recovery.json`,
as step 4 of [SQLite backups and recovery](deployment.md#sqlite-backups-and-recovery)
describes. With no volume of this name yet, the first command creates it
with your keys and restores the database. The second copies the files back.
The server runs as uid 10001 and reads the copy through a read-only mount.
On Linux, give the copy to that user first. Docker Desktop on macOS and
Windows does not need this step:

```bash
sudo chown -R 10001:10001 xenon-sync-backup
```

Then restore:

```bash
docker compose -f docker-compose.standalone.yml run --rm -v "$PWD/xenon-sync-backup:/restore:ro" \
  -e JWT_SIGNING_KEY="$(cat xenon-sync-keys/jwt-signing-key)" \
  -e BACKUP_ENCRYPTION_KEY="$(cat xenon-sync-keys/backup-encryption-key)" \
  xenon-sync restore-backup /restore/backups/xenonsync-sqlite-v1-<time>-manual.sqlite.zst.age
docker compose -f docker-compose.standalone.yml run --rm -v "$PWD/xenon-sync-backup:/restore:ro" \
  --entrypoint cp xenon-sync -R /restore/files/. /data/files/
docker compose -f docker-compose.standalone.yml run --rm -v "$PWD/xenon-sync-backup:/restore:ro" \
  xenon-sync reconcile-sqlite /restore/recovery.json
docker compose -f docker-compose.standalone.yml up -d
```

To restore over an existing volume instead, stop the server, copy its
`/data/files` aside, and run the same commands without the `-e` lines.
Update the extensions before they reconnect.

**Updating.** Back up first, check out the release you want, then rebuild and
restart: `docker buildx bake && docker compose -f docker-compose.standalone.yml up -d`.
Startup applies the migrations.

`standalone/check.sh` runs this section against the built image.

### Configure the secrets (options A to D)

**Existing installation:** preserve your shell settings, environment files
or stack settings and follow [Updating and backups](#updating-and-backups).
If your deployment used a file that is now missing, restore the original
settings before starting. PostgreSQL retains its initial password, and changing
the signing key invalidates existing access tokens.

**New installation:** for Docker Compose, clone the repository once.
Skip the clone if you already have the checkout. For [Portainer](#c-portainer-or-another-stack-ui),
enter the settings in the stack environment instead.

```bash
git clone https://github.com/xenonbrowser/sync.git xenon-sync
cd xenon-sync
```

From the repository root, create the configuration for a fresh database.
This command leaves an existing `.env` untouched.

```bash
if [ ! -e .env ] && [ ! -L .env ]; then
  (
    set -eC
    umask 077
    password=$(openssl rand -hex 32)
    signing_key=$(openssl rand -base64 48)
    sed -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$password|" \
        -e "s|^JWT_SIGNING_KEY=.*|JWT_SIGNING_KEY=$signing_key|" .env.example > .env
  )
fi
```

Check the settings before starting the stack.

- `POSTGRES_PASSWORD` protects the database. Use a hex value as above: the
  password is embedded in a connection URL, where characters such as `/` or
  `@` would break it. The server refuses to start while it still contains the
  placeholder text.
- `JWT_SIGNING_KEY` signs device access tokens and web session cookies. The
  server refuses to start while it still contains the placeholder text
  (`change-me` or `replace-me`). Keep it stable: changing it invalidates every
  outstanding access token and signs every dashboard session out (refresh
  tokens are unaffected).
- Set `CORS_ALLOWED_ORIGINS` to your public dashboard origin, for example
  `https://sync.example.com`. Only requests from a different origin are
  checked against it; with the default single-origin setup it is not used.

The other variables are optional; see [Configuration](#configuration).

### A. Docker Compose with prebuilt images (recommended)

For a new deployment, choose a [published Xenon Sync release](https://github.com/xenonbrowser/sync/releases).
Check [both packages](deployment.md#deploying-prebuilt-images-portainer-etc)
are available. If either is missing, wait or use [option B](#b-docker-compose-built-from-source)
on a host with a checkout and build tools. For an existing stack, follow
[Updating and backups](#updating-and-backups) and stop there.

Use `docker-compose.prod.yml` from the selected release and follow
[Start prebuilt services](#start-prebuilt-services) below.

### B. Docker Compose, built from source

The source build uses your working tree and ignores `XENON_SYNC_VERSION`.
For a release installation, use a clean checkout and choose a version from
[Xenon Sync releases](https://github.com/xenonbrowser/sync/releases).
Use only tags listed on that release page. Enter the selected release
version without the leading `v`. If you came from option A, use the same
image version. Keep the original Compose project and configuration when
upgrading. The release workflow stamps the server version into both Cargo
files before building. Use the same script so logs and backup headers
identify the selected release.

```bash
read -r -p 'Release version without v: ' version &&
  git fetch origin tag "v${version:?Enter a release version}" &&
  git switch --detach "refs/tags/v$version" &&
  .github/scripts/set-cargo-version.sh "$version" &&
  docker compose up -d --build
```

The stamp can leave local changes in `server/Cargo.toml` and `server/Cargo.lock`,
even if the build fails. Before switching tags again, inspect `git diff`
and revert only the generated version edits. Keep any local work.

If the tag is unavailable, stop and check the release. Starting a newer
checkout can migrate the database. To try Xenon Sync before its first
release, use a fresh clone and a separate, empty database. Run
`docker compose up -d --build` there to build the checked-out source.

The first build takes a few minutes (it compiles the Rust server and builds
the dashboard). The dashboard is then at `http://localhost:5173`.

### C. Portainer or another stack UI

For an existing stack, follow [Updating and backups](#updating-and-backups)
and stop there. For a new stack, wait until [both prebuilt images](deployment.md#deploying-prebuilt-images-portainer-etc)
are available. The web editor cannot build a missing image from source.

Copy `docker-compose.prod.yml` from the selected Xenon Sync release into
**Stacks → Add stack → Web editor**. Set `POSTGRES_PASSWORD`, `JWT_SIGNING_KEY`,
`CORS_ALLOWED_ORIGINS` and `XENON_SYNC_VERSION` in the stack environment.
Use the version without the leading `v`. Check both
[full image references](#start-prebuilt-services) before deploying.

### D. Reverse proxy with HTTPS

Options A to C leave `web` listening on `WEB_PORT` (5173). To use Xenon Sync
from other machines, put a TLS-terminating proxy in front of it. The proxy
must forward WebSocket upgrades (the extension uses one) and pass the client's
scheme (`X-Forwarded-Proto`) and address (`X-Forwarded-For`) on.

[Caddy](https://caddyserver.com/) does all of that by default. If it runs in
the same Docker network as `web`:

```caddyfile
sync.example.com {
    reverse_proxy web:80
}
```

For nginx:

```nginx
location / {
    proxy_pass http://web:80;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";

    # nginx's default request limit (1 MB) is far below the server's upload
    # limit, so raise it, or large history uploads fail with 413.
    client_max_body_size 150m;
    proxy_read_timeout 3600s;
}
```

Traefik and other proxies need the same three things (and, like nginx, must
allow large request bodies). Details, including how
real client IPs reach the rate limiter and when to narrow
`WEB_TRUSTED_PROXY_CIDRS`, are in [`deployment.md`](deployment.md).

### The server's address

The extension and dashboard use one HTTPS origin, for example
`https://sync.example.com`, with no path. Whatever you put in front of the
server must serve, on that origin:

- the dashboard at `/` and the API under `/api/xenon/v1/`, unchanged;
- `GET /api/xenon/v1/version`, without credentials, answering the
  [version document](protocol.md#13-protocol-compatibility);
- the WebSocket at `/api/xenon/v1/ws`, with the upgrade forwarded and
  long-lived connections allowed ([option D](#d-reverse-proxy-with-https));
- a certificate the browsers trust, also when only your own network reaches
  the server. For a self-signed one or your own authority, every computer has
  to trust it first;
- no redirect, not even to another path or from `http://`: clients refuse one.

Check it from another machine before connecting a browser:

```bash
curl -s https://sync.example.com/api/xenon/v1/version   # {"apiVersion":"v1",...}
```

### Database and file storage

The database (PostgreSQL or SQLite) and the place encrypted snapshots and
restore points are kept (the database itself, a local directory or an
S3-compatible bucket) are separate choices, so there are six
[supported combinations](architecture.md#profile-capabilities). The
one-container quick start uses SQLite with files in `/data/files`; the
Compose stack uses PostgreSQL with files in the database. A local directory
must be on a persistent local disk; for files off the host, use a
[bucket](deployment.md#s3-compatible-bucket).

Changing `DATABASE_URL` or `FILE_STORAGE` never converts anything: the
server starts empty, or refuses to start, on the new setting. To move an
existing installation, stop it and use the verified
[`migrate` command](deployment.md#moving-an-installation), which copies,
checks and leaves the source intact for rollback. Its destination is
always a new, empty database. For example, after a backup, to move a Compose
stack to an empty PostgreSQL database with files in a bucket, both written
into `destination.env` as in [step 2](deployment.md#steps):

```bash
docker compose stop server
docker compose run --rm -v ./destination.env:/run/destination.env:ro server migrate check /run/destination.env
docker compose run --rm -v ./destination.env:/run/destination.env:ro server migrate copy /run/destination.env
docker compose run --rm -v ./destination.env:/run/destination.env:ro server migrate verify /run/destination.env
```

Then put the destination's settings in `.env` and start the server.
[`server/tests/migrate_flow.rs`](../server/tests/migrate_flow.rs) runs these
moves between every database and file store ([testing](testing.md#moving-an-installation)).

### E. Without Docker

Use a stable Rust toolchain with a C compiler, Node.js (the major in
`.node-version`) and pnpm (`corepack enable pnpm`). Build the same binary
for either database and serve the dashboard from a web server.

```bash
git clone https://github.com/xenonbrowser/sync.git xenon-sync
cd xenon-sync/server
SQLX_OFFLINE=true cargo build --release --locked
cd ..
pnpm install --frozen-lockfile
pnpm --dir web run build
```

Configure the server with a `.env` file in the directory you run it from (it
is read at startup and is git-ignored):

```bash
cd server
if [ ! -e .env ] && [ ! -L .env ]; then
  (umask 077 && cp .env.example .env)
fi
```

For a new configuration, set `JWT_SIGNING_KEY` to the output of
`openssl rand -base64 48` and add `BEHIND_PROXY=true` and
`CORS_ALLOWED_ORIGINS=https://sync.example.com`. Keep
`BIND_ADDR=127.0.0.1:8080` so only the proxy can reach it.

Choose one database before starting the server.

- **SQLite**, for one server on persistent local disk. Create the private
  directory and replace the PostgreSQL URL in `.env` with
  `DATABASE_URL=sqlite:///var/lib/xenon/sync.db`. Follow the
  [SQLite volume and configuration requirements](deployment.md#sqlite).
  Run `./target/release/xenon-sync-server init-sqlite` once for a new file.
- **PostgreSQL 16**. Create the database and role below with a unique
  alphanumeric password, then save the matching
  `DATABASE_URL=postgres://xenonsync:choose-a-password@127.0.0.1:5432/xenonsync`
  in `.env`.

```bash
sudo -u postgres createuser xenonsync
sudo -u postgres createdb -O xenonsync xenonsync
sudo -u postgres psql -c "ALTER ROLE xenonsync PASSWORD 'choose-a-password'"
```

Start either configuration from `server/` with the saved environment.

```bash
./target/release/xenon-sync-server
```

The server applies its database migrations itself on startup. To keep it
running, use a service manager; a systemd unit is in
[`deployment.md`](deployment.md#running-without-docker).

Finally, serve `web/dist` and send `/api/` to the server from one origin, with
TLS. For example with Caddy, after copying `web/dist` to `/var/www/xenonsync`:

```caddyfile
sync.example.com {
    handle /api/* {
        # Caddy appends the client address to X-Forwarded-For; with
        # BEHIND_PROXY=true the server rate-limits on that rightmost entry.
        reverse_proxy 127.0.0.1:8080
    }
    handle {
        root * /var/www/xenonsync
        try_files {path} /index.html
        file_server
    }
}
```

Set `BEHIND_PROXY=true` only when a proxy you control is the sole way to reach
the server, as here. This setup doesn't get the security headers that the
`web` image's nginx adds; copy them from
[`web/security-headers.conf`](../web/security-headers.conf) into your proxy.

### F. Local trial on `localhost`

To look around without a domain or certificate, use option B and open
`http://localhost:5173`. In the extension, use `http://localhost:5173` as the
Server URL; loopback addresses are the one case where plain HTTP is allowed.

Compose publishes `WEB_PORT` on all network interfaces by default. On a shared
network, change the `web` service's port mapping to
`"127.0.0.1:${WEB_PORT:-5173}:80"` so only your machine can reach it.

## 2. Create your account

Open the dashboard in your browser (`https://sync.example.com`, or
`http://localhost:5173` for a trial) and choose **Register**. Enter an email
and a password. The account key that encrypts your data is created in your
browser and locked with this password, so neither the server operator nor the
developer can reset it or read your data without it.

The dashboard then shows your **recovery code**, once. Save it somewhere safe
and offline (print it, or keep it in a password manager): if you forget your
password, it's the only way to set a new one without losing your data.

Registration is open by default. **On any instance reachable from the
internet, close it once your accounts exist** (see
[Lock it down](#4-connect-your-browser-and-lock-the-server-down)).

## 3. Install the extension

No browser's store has the extension yet. Download the file for your browser
from the [Releases](https://github.com/xenonbrowser/sync/releases) page and
compare its SHA-256 sum with the release's `SHA256SUMS`.

| Browser | File |
|---------|------|
| Chrome, Chromium, Brave, Helium, Opera, Vivaldi | `xenon-sync-extension-chromium-<version>.zip` |
| Firefox | `xenon-sync-extension-firefox-<version>.zip` |

[Browsers](browsers.md) lists the versions it was tested in and what each one
cannot do. Microsoft Edge, Safari and phones are not supported.

**Chromium browsers:**

1. Unzip the file into a folder that stays where it is. The browser loads the
   extension from there every time it starts.
2. Open `chrome://extensions` (`opera://extensions` in Opera) and turn on
   **Developer mode**.
3. Choose **Load unpacked** and select the folder.

To update, replace what is in the folder and press the extension's reload button
on the same page. It stays connected.

**Firefox:**

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on…** and pick the ZIP file.

The file is not signed by Mozilla, so Firefox removes the extension when it
closes. Load it again after each start.

**From source**, for your own server only:

```bash
pnpm install --frozen-lockfile
pnpm --dir extension run build            # Chromium: load extension/dist
pnpm --dir extension run build:firefox    # Firefox: load extension/dist-firefox/manifest.json
```

## 4. Connect your browser, and lock the server down

1. Click the Xenon Sync toolbar icon. In **Connect this browser**, open **Use
   your own server** if it is there, and enter the **Server URL**, your
   **Email**, your **Password**, and a **Device name** for this browser. The
   Server URL is [the address](#the-servers-address) of your dashboard, for
   example `https://sync.example.com`, with its port if that is not 443 and
   without a path.
2. Click **Connect**. The browser asks for permission to talk to that one
   server address; allow it. The extension requests access to that origin only
   (in Firefox to that host with every port), never to all sites. If it cannot
   connect, [troubleshooting](troubleshooting.md) has the common causes.
3. Repeat on every browser you want to sync. Each one signs in with the same
   email and password and ends up with the same account key. Instead of the
   password, you can click **Log in with device instead** and approve the
   request from the popup of a browser that's already connected, after
   checking that both show the same phrase.
4. **[Close registration](deployment.md#closing-registration)** after creating
   your accounts. Apply the setting to the running deployment and verify
   `registrationEnabled` is `false` before leaving it online.

Initial sync starts right away. Large histories are uploaded in chunks in the
background, so the first full sync of a big profile can take a while.

## Configuration

Compose reads these from `.env` (see [`.env.example`](../.env.example), which
documents each one; every setting the server reads is listed in
[`deployment.md`](deployment.md#configuration-reference)). The ones
you are most likely to touch:

| Variable | Default | Purpose |
|----------|---------|---------|
| `POSTGRES_PASSWORD` | none, required | Database password |
| `JWT_SIGNING_KEY` | none, required | Signs device access tokens and web session cookies; at least 32 characters, never a placeholder |
| `XENON_SYNC_VERSION` | none, required for `docker-compose.prod.yml` | Released image version to run |
| `CORS_ALLOWED_ORIGINS` | empty | Origins allowed to call the API from a different origin |
| `ALLOW_REGISTRATION` | `true` | Set to `false` to close sign-ups once your accounts exist |
| `REQUIRE_ENCRYPTION` | `true` | Reject unencrypted sync data. Leave it on for real data |
| `MAX_ACCOUNT_STORAGE_BYTES` | 5 GiB | Cap on stored sync data per account |
| `WEB_PORT` | `5173` | Host port the dashboard listens on |
| `WEB_TRUSTED_PROXY_CIDRS` | private ranges | Proxies whose `X-Forwarded-For` is trusted; narrow it if `web` is published directly |
| `LOG_FORMAT` | `text` | `json` writes one JSON object per log line, for a log collector |

Running the server outside Docker uses the same names plus `DATABASE_URL`,
`BIND_ADDR` (default `127.0.0.1:8080`) and `BEHIND_PROXY`; see
[`server/.env.example`](../server/.env.example) and
[`deployment.md`](deployment.md). The server checks its settings at
startup and refuses to start, naming the variable, when one is invalid.

## Before you expose it to the internet

- [ ] **HTTPS** through a reverse proxy in front of `web`. Nothing here works
  properly over plain HTTP.
- [ ] Strong, unique **`POSTGRES_PASSWORD`** and **`JWT_SIGNING_KEY`**.
- [ ] **`REQUIRE_ENCRYPTION`** left at its default (`true`).
- [ ] **`ALLOW_REGISTRATION=false`** once your accounts exist, or anyone who
  finds the URL can sign up and store up to `MAX_ACCOUNT_STORAGE_BYTES` (5 GiB
  by default) each on your server.
- [ ] **Backups** of the database, copied off the host, with a tested restore
  (see below). Backups don't help with a forgotten password; only the user's
  recovery code does.
- [ ] **`XENON_SYNC_VERSION`** pinned to a released version when using
  `docker-compose.prod.yml`, and updated deliberately.
- [ ] If `web` is published directly rather than reached only through your
  proxy on the Docker network, narrow **`WEB_TRUSTED_PROXY_CIDRS`**, or bind
  `WEB_PORT` to loopback.

## Updating and backups

Read the [changelog](../CHANGELOG.md) and back up the database before
changing versions. These steps apply only to Xenon Sync installations.

Check the [backup prerequisites](deployment.md#before-an-upgrade) first.
With a valid `BACKUP_ENCRYPTION_KEY` and persistent backup storage, use
the [Portainer console](deployment.md#portainer-backup) or the
[Compose commands](deployment.md#commands) on the running stack. If the
key or mount is missing or the backup fails, use a verified
[host database backup](deployment.md#host-database-backup) before continuing.

Migrations run at startup. Choose one path and stop when it completes.
Keep your project or stack name, original settings,
volume mappings and local overrides. Never remove the database or backup
volumes during an upgrade.

- **Source builds:** repeat [option B](#b-docker-compose-built-from-source)
  for the selected release in your existing checkout.
- **Prebuilt Compose and Portainer:** confirm both images are available for
  the selected [Xenon Sync release](https://github.com/xenonbrowser/sync/releases).
  If either is unavailable, leave the current stack running and defer the
  upgrade. Save the old definition and settings. Obtain `docker-compose.prod.yml`
  from the selected release and reconcile any local changes **before pulling**.
  Older definitions still reference the previous registry owner. Changing
  the version alone leaves those image names unchanged.

  - **Compose:** update the definition in the same project directory.
    Keep the original configuration source, including any exported shell
    settings. Follow [Start prebuilt services](#start-prebuilt-services).
  - **Portainer:** edit the existing stack in place. Replace its saved
    definition with the reconciled one, preserve the environment and update
    `XENON_SYNC_VERSION` without the leading `v`. Verify both image references
    below and the existing volume mappings before redeploying. If either
    image cannot be pulled, defer the cutover. A pasted stack cannot use
    the source-build command.

### Start prebuilt services

From the configured project directory, set `XENON_SYNC_VERSION` to the
selected release without the leading `v`. Keep all other settings unchanged.

- **Shell:** export the selected version in the same shell as your other
  settings. Keep it exported for every command. No `.env` file is required.
- **Environment file:** update the version in the file you already use.
  Only then run `unset XENON_SYNC_VERSION` to clear a stale shell override.

The examples use the default project and a single production file. Retain
your existing project name, any custom `--env-file` and all `-f` overrides
on every invocation. Compose reads the default `.env` automatically if present.

```bash
docker compose -f docker-compose.prod.yml config --images
```

Check the two Xenon entries against these complete references, replacing
`<version>` with your selected image tag. Stop if either differs.

- `ghcr.io/xenonbrowser/xenon-sync-server:<version>`
- `ghcr.io/xenonbrowser/xenon-sync-web:<version>`

Only after both match, run in the same shell:

```bash
docker compose -f docker-compose.prod.yml pull &&
  docker compose -f docker-compose.prod.yml up -d
```

### Backup and restore

Portainer web editor users can [create a backup from the server console](deployment.md#portainer-backup)
without a host checkout. The following commands assume a Compose checkout.

For prebuilt installations, substitute `docker compose -f docker-compose.prod.yml`
for `docker compose` in the examples below. Retain your project name and overrides.

To schedule encrypted database backups to the `xenon-backup` volume,
[enable and verify the schedule](deployment.md#turning-it-on). If the
stack explicitly disables scheduling, adding a key alone will not enable it.

By default it runs every day at 03:00 UTC and keeps the newest 7 scheduled
files (`BACKUP_CRON`, `BACKUP_KEEP_LAST`; manual and pre-restore files are kept
until you delete them). Copying the files off the host is up to
you. Restore is a command on the host, with the server stopped:

```bash
docker compose stop server
docker compose run --rm server restore-backup      # newest backup, or name a file
docker compose up -d server
```

`backup-now` and `list-backups` work the same way. The files hold each
account's key only in wrapped form, so they are useless without the account
password, but they also contain account emails and device names: keep them as
private as the database. Details, restore steps and a disaster recovery
checklist are in [`deployment.md`](deployment.md#backups). Plain
`pg_dump` (`docker compose exec postgres pg_dump -U xenonsync xenonsync`) still
works too.
