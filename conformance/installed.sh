#!/usr/bin/env bash
# Runs the end-to-end tests of the built extension (extension/e2e) against a server of your own, on a throwaway
# installation, for the handoff report (docs/handoff.md):
#
#   sqlite      the quick start's image (`docker buildx bake` builds it)
#   postgresql  Docker Compose with PostgreSQL, built from this checkout, and the rulesets test too
#
# Chromium syncs with a second Chromium, then with Firefox. Writes one JSON file per run into the directory and exits
# 1 when a check failed. Needs Docker, curl, openssl, the workspace installed and both packages built. Leaves nothing
# behind.
#
#   XENON_SYNC_E2E_BROWSER=<chromium> XENON_SYNC_E2E_FIREFOX=<firefox> conformance/installed.sh <server> <directory>
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
server=${1:?usage: conformance/installed.sh sqlite|postgresql <directory>}
mkdir -p "${2:?usage: conformance/installed.sh sqlite|postgresql <directory>}"
XENON_SYNC_E2E_REPORTS=$(cd "$2" && pwd)
firefox=${XENON_SYNC_E2E_FIREFOX:?names the Firefox to run}
: "${XENON_SYNC_E2E_BROWSER:?names the Chromium to run}"
port=${XENON_SYNC_PORT:-18380}

case $server in
    sqlite) file=docker-compose.standalone.yml ;;
    postgresql) file=docker-compose.yml ;;
    *)
        echo "unknown server $server" >&2
        exit 2
        ;;
esac
POSTGRES_PASSWORD=$(openssl rand -hex 32)
JWT_SIGNING_KEY=$(openssl rand -hex 48)
export POSTGRES_PASSWORD JWT_SIGNING_KEY CORS_ALLOWED_ORIGINS='' XENON_SYNC_PORT=$port WEB_PORT=127.0.0.1:$port
export XENON_SYNC_E2E_REPORTS XENON_SYNC_E2E_LABEL=$server XENON_SYNC_E2E_URL=http://localhost:$port

# A checkout's own .env belongs to its installation.
stack() { docker compose -p "xenon-installed-$server-$$" -f "$root/$file" --env-file /dev/null "$@"; }
trap 'stack down -v --remove-orphans >/dev/null 2>&1 || true' EXIT

stack up -d --build
curl -fsS --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null "$XENON_SYNC_E2E_URL/api/xenon/v1/version"

failed=0
node "$root/extension/e2e/sync.e2e.mjs" || failed=1
XENON_SYNC_E2E_BROWSER_B=$firefox node "$root/extension/e2e/sync.e2e.mjs" || failed=1
[ "$server" = sqlite ] || node "$root/extension/e2e/rulesets.e2e.mjs" || failed=1
exit "$failed"
