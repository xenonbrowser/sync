# Xenon Sync

[![CI](https://github.com/xenonbrowser/sync/actions/workflows/ci.yml/badge.svg)](https://github.com/xenonbrowser/sync/actions/workflows/ci.yml)
[![Release](https://github.com/xenonbrowser/sync/actions/workflows/release.yml/badge.svg)](https://github.com/xenonbrowser/sync/actions/workflows/release.yml)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue.svg)](LICENSE)

**Xenon Sync** is a self-hosted, end-to-end encrypted sync server for your
browser. It syncs bookmarks, history, and (optionally) open tabs and tab
groups across your devices, through a server you run yourself.

Runs in **Chrome**, **Brave**, **Helium** and other Chromium browsers (120+), and in
**Firefox** desktop (159+). [Browsers](docs/browsers.md) lists the ones it was tested in.

- **You own the data.** Keep data in PostgreSQL or run one server with [SQLite on local disk](docs/deployment.md#sqlite).
- **End-to-end encrypted.** The server only stores ciphertext; your password
  never leaves your devices.
- **Multi-device.** Connect any number of browsers; manage them from the web
  dashboard.
- **Simple to run.** One container, or a Compose stack with PostgreSQL.
- **Independent.** A self-hosted server needs no Xenon account and never
  contacts the managed Xenon Account service, Convex, Vercel, Resend or
  PostHog. See [managed or self-hosted](docs/installation.md#managed-or-self-hosted).

Passwords, cookies and site sessions are **not** synced.

## What it syncs

| Data           | Status                                             |
|----------------|----------------------------------------------------|
| Bookmarks      | Full sync, including folders and moves             |
| History        | Synced into the browser's own history ([limits](docs/limitations.md)) |
| Tabs / windows | Optional                                           |
| Tab groups     | Title, color and collapsed state                   |
| Restore points | Encrypted bookmark snapshots you can roll back to  |
| Passwords      | Out of scope                                       |

## Quick start

Already running Xenon Sync? Follow [Updating and backups](docs/installation.md#updating-and-backups)
and stop there. Keep your existing deployment method.

To try it, or for one server for a few people, [start one container](docs/installation.md#quick-start-one-container-with-sqlite)
with SQLite and a data volume.

For a PostgreSQL installation, [configure the stack](docs/installation.md#configure-the-secrets-options-a-to-d),
then choose [prebuilt images](docs/installation.md#a-docker-compose-with-prebuilt-images-recommended),
[a source build](docs/installation.md#b-docker-compose-built-from-source) or
[Portainer](docs/installation.md#c-portainer-or-another-stack-ui). The
[installation guide](docs/installation.md) covers HTTPS, registration and
connecting the extension.

## Documentation

| Document | Contents |
|----------|----------|
| [Installation](docs/installation.md) | The self-hosting guide: requirements, server setup, HTTPS, account, extension, configuration, updates and backups |
| [Usage](docs/usage.md) | Extension popup, restore points, rulesets, web dashboard, passwords |
| [Troubleshooting](docs/troubleshooting.md) | Common errors and fixes |
| [Limitations](docs/limitations.md) | Known limits |
| [Deployment](docs/deployment.md) | Operating a server: topology, proxy, config reference, backups, moving an installation; the managed service |
| [Architecture](docs/architecture.md) | Components, data flow, topology |
| [Protocol](docs/protocol.md) | Sync protocol and REST/WebSocket API |
| [Encryption](docs/encryption.md) | Key hierarchy and encryption envelope |
| [Security](docs/security.md) | Threat model and hardening |
| [Browsers](docs/browsers.md) · [Firefox](docs/firefox.md) · [Safari](docs/safari.md) | Browser-specific notes |
| [Releasing](docs/releasing.md) | Release process (maintainers) |
| [Privacy](PRIVACY.md) (data inventory, managed and self-hosted) · [Changelog](CHANGELOG.md) · [Accessibility](ACCESSIBILITY.md) | |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as
described in [`SECURITY.md`](SECURITY.md).

## License

Xenon Sync is licensed under [GPL-3.0-only](LICENSE). See [Notices](NOTICE.md)
for third-party attribution. Each build includes `THIRD_PARTY_LICENSES.txt`.
