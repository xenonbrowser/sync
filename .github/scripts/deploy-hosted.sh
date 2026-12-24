#!/usr/bin/env bash
# Deploys the commit checked out here to one environment of the managed service. The GitHub Environment supplies the
# secrets and variables (docs/deployment.md, "Automated deployments"). Safe to run again for the same commit.
#
# Usage, from the repository root:
#   .github/scripts/deploy-hosted.sh all      Convex first, then the account portal and the status page
#   .github/scripts/deploy-hosted.sh status   the status page alone
set -euo pipefail

VERCEL_CLI=vercel@69.8.0

target="${1:-}"
if [[ "$target" != all && "$target" != status ]]; then
  echo "usage: deploy-hosted.sh all|status" >&2
  exit 2
fi
: "${VERCEL_TOKEN:?}" "${VERCEL_ORG_ID:?}" "${VERCEL_STATUS_PROJECT_ID:?}" "${STATUS_PAGE_URL:?}"
if [[ "$target" == all ]]; then
  : "${CONVEX_DEPLOY_KEY:?}" "${CONVEX_CLOUD_URL:?}" "${VERCEL_ACCOUNT_PROJECT_ID:?}" "${ACCOUNT_PORTAL_URL:?}"
fi
ledger_key="${CONVEX_LEDGER_DEPLOY_KEY:-}"
account_bypass="${VERCEL_ACCOUNT_BYPASS_SECRET:-}"
status_bypass="${VERCEL_STATUS_BYPASS_SECRET:-}"
# Only the provider commands below get a credential, never a build or a type check.
export -n CONVEX_DEPLOY_KEY CONVEX_LEDGER_DEPLOY_KEY VERCEL_TOKEN VERCEL_ACCOUNT_BYPASS_SECRET VERCEL_STATUS_BYPASS_SECRET

fail() {
  echo "::error::$1"
  exit 1
}

for bypass in "$account_bypass" "$status_bypass"; do
  if [[ -n "$bypass" && ! "$bypass" =~ ^[A-Za-z0-9_-]+$ ]]; then
    fail "Vercel protection bypass secret contains unsupported characters."
  fi
done

fetch() {
  curl --fail --silent --show-error --proto '=https' --max-time 20 "$@"
}

fetch_site() { # URL, optional Vercel Deployment Protection bypass secret
  if [[ -n "${2:-}" ]]; then
    printf 'header = "x-vercel-protection-bypass: %s"\n' "$2" | fetch --config - "$1"
  else
    fetch "$1"
  fi
}

# A new deployment can take a moment to answer at its public address.
smoke() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    if "$@"; then return 0; fi
    if [[ "$attempt" != 6 ]]; then sleep 10; fi
  done
  fail "Smoke check failed: $*"
}

convex_answers() {
  fetch "${CONVEX_CLOUD_URL%/}/api/query" -H 'Content-Type: application/json' \
    -d '{"path":"version:version","args":{},"format":"json"}' |
    jq -e '.status == "success" and .value.protocol == "xenon-sync" and .value.profile == "hosted"' >/dev/null
}

# The page names this build's entry script, whose file name is a hash of its content.
portal_serves_build() {
  local entry page
  entry="$(grep -o '/assets/index-[^"]*\.js' .vercel/output/static/index.html)" || return 1
  page="$(fetch_site "${ACCOUNT_PORTAL_URL%/}/" "$account_bypass")" || return 1
  [[ "$page" == *"$entry"* ]]
}

# This build's feed or a later one: a status refresh can land in between.
status_serves_build() {
  local built served
  built="$(jq -er .generatedAt .vercel/output/static/status.json)" || return 1
  served="$(fetch_site "${STATUS_PAGE_URL%/}/status.json" "$status_bypass" | jq -er .generatedAt)" || return 1
  [[ ! "$served" < "$built" ]]
}

deploy_convex() { # directory, path to the CLI from there, deploy key
  (cd "$1" && CONVEX_DEPLOY_KEY="$3" "$2" deploy --codegen disable --typecheck disable)
}

vercel() {
  pnpm dlx "$VERCEL_CLI" "$@"
}

deploy_site() { # Vercel project ID, the Root Directory that project must have
  export VERCEL_PROJECT_ID="$1"
  rm -rf .vercel
  VERCEL_TOKEN="$VERCEL_TOKEN" vercel pull --yes --environment=production
  # Swapped project IDs would put one site on the other's domain.
  if [[ "$(jq -r .settings.rootDirectory .vercel/project.json)" != "$2" ]]; then
    fail "The Vercel project for $2 has another Root Directory. Check its project ID and settings."
  fi
  vercel build --prod
  VERCEL_TOKEN="$VERCEL_TOKEN" vercel deploy --prebuilt --prod
}

if [[ "$target" == all ]]; then
  # The ledger holds the deletion records a restore depends on, so its functions never go to the account deployment.
  if [[ -n "$ledger_key" ]]; then
    if [[ "$ledger_key" == project:* || "${ledger_key%%|*}" == "${CONVEX_DEPLOY_KEY%%|*}" ]]; then
      fail "CONVEX_LEDGER_DEPLOY_KEY must be a deployment key of the ledger's own deployment."
    fi
  fi
  pnpm --dir hosted run typecheck
  deploy_convex hosted node_modules/.bin/convex "$CONVEX_DEPLOY_KEY"
  if [[ -n "$ledger_key" ]]; then
    (cd hosted && node_modules/.bin/tsc --noEmit -p ledger/convex/tsconfig.json)
    deploy_convex hosted/ledger ../node_modules/.bin/convex "$ledger_key"
  fi
  # A portal newer than its service offers sign-in methods the service lacks, so Convex has to answer first.
  smoke convex_answers
  deploy_site "$VERCEL_ACCOUNT_PROJECT_ID" web
  smoke portal_serves_build
fi

deploy_site "$VERCEL_STATUS_PROJECT_ID" web/status
smoke status_serves_build
