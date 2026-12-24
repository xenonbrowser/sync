# Agent instructions

Before editing anything, read and apply the
[working agreement](https://github.com/MaudeCode/.github/blob/main/REPOSITORIES.md#agent-instructions). This file adds
only what is local to this repository. A change to a shared rule goes to that page, not here.

**Tracker.** Kanvil project `XSYNC`. Scopes:
- `server`: the Rust sync API and WebSocket server, its migrations and SQLx cache (`server/`), and the managed Convex account backend (`hosted/`)
- `extension`: the Manifest V3 browser extension, the sync client (`extension/`)
- `web`: the React dashboard (`web/`)
- `tooling`: CI, release, scripts, Compose files and agent documentation (`.github/`, `docker-compose*.yml`, root files)

**Product scope.** Only Xenon Sync clients, servers and releases are supported.
Use published Xenon Sync releases for examples and upgrade paths. Keep the
changelog specific to Xenon Sync. Preserve required copyright notices.
After the first deployment, treat shipped migrations as append-only.

**Encryption exception.** Xenon Sync is end-to-end encrypted: the server stores operation payloads, rulesets and
wrapped keys as opaque ciphertext and never holds a key that opens them. The working agreement's server-owned state
rule therefore stops at the ciphertext. Whatever must be computed from encrypted content (key derivation, encryption and
decryption, applying operations to the browser, ruleset matching, the dashboard's Vault view) stays in the clients;
where both clients compute the same thing, they must agree. [`docs/encryption.md`](docs/encryption.md) owns that model and
[`docs/protocol.md`](docs/protocol.md) owns the wire format and endpoints; both are normative. Read them before changing
sync behavior, and update them in the same change as the code.

**Validation.** [`CONTRIBUTING.md`](CONTRIBUTING.md) holds the setup and the exact commands CI runs for each directory.
[`docs/testing.md`](docs/testing.md) says where each suite lives: server integration tests on a disposable PostgreSQL,
the extension and dashboard checks, and the cross-client crypto fixtures.

**Shared design system.** The React dashboard (`web/`), the extension's own pages (`extension/`) and independent
static builds consume `@xenonbrowser/design`
from the single workspace `catalog:` pin in [`pnpm-workspace.yaml`](pnpm-workspace.yaml).
- Import `@xenonbrowser/design/styles/index.css` only through [`web/src/index.css`](web/src/index.css) with cascade
  layers declared in order (`@layer theme, base, xenon.tokens, xenon.base, xenon.controls, components, utilities;`),
  and bind UI styling to semantic `--xn-*` tokens or their `@theme inline` Tailwind utilities (`bg-xn-*`, `text-xn-*`,
  `border-xn-*`). Never duplicate Xenon brand hex values, `Unbounded` `@font-face` rules, or `@xenonbrowser/design`
  assets outside the package. The one exception is the code email, [`hosted/convex/message.ts`](hosted/convex/message.ts):
  mail apps read no CSS variables, so it copies the tokens it uses and the logo, and its test compares the colors.
- Reuse [`web/src/components/Layout.tsx`](web/src/components/Layout.tsx) (`variant="app"` and `variant="auth"`) so
  every signed-out and authenticated page inherits the atmospheric Xenon surface (`data-xn-surface="marketing"`,
  with `data-xn-burst="subpage"` reserved for the signed-out `auth` shell, dark indigo default with pale-ice
  `data-xn-theme="light"` toggle), Xenon brand mark, language selector, skip link, and localized GPLv3 legal notices
  (`/LICENSE`, `/NOTICE.md`, and source repository link) from one place. Preserve `.recovery-kit-print` print
  isolation.
- The extension's pages load only [`extension/src/ui.css`](extension/src/ui.css), which imports the shared stylesheet in
  the same layer order. Style them with the `data-xn-*` controls and `--xn-*` tokens, build buttons and status lines with
  [`controls.ts`](extension/src/popup/controls.ts), and never inject a stylesheet into a visited page. Run
  `pnpm --dir extension run design:check` after changing them.
- For independent static consumers (such as the status page), export the pinned static asset bundle via
  `pnpm --dir web run design:static -- --out <dir>` instead of adding a second design dependency or requiring the
  dashboard API/auth runtime.
- Keep authentication, recovery, encryption, and application state local to Sync.
- Change the workspace `catalog:` design pin only with `pnpm --dir web run design:update` (CONTRIBUTING.md, "Design
  updates"): it pins a published release's full source commit, which Dependabot does not update.
- Run `pnpm --dir web test` (which runs `@xenonbrowser/design/check` source drift checks alongside Vitest) and
  `pnpm --dir web run design:check` (offline browser audit across light/dark, RTL, reduced motion, 200% text, subpath
  builds, print isolation, and the full phone and iPhone Duo viewport matrix) whenever changing dashboard styling,
  layout, or design pins.
