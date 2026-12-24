#!/usr/bin/env bash
# Checks that one environment of the managed service answers at its public addresses.
#
# Usage: CONVEX_CLOUD_URL=... SITE_URL=... [VERCEL_ACCOUNT_BYPASS_SECRET=...] .github/scripts/smoke-hosted.sh
set -euo pipefail

: "${CONVEX_CLOUD_URL:?}" "${SITE_URL:?}"
bypass="${VERCEL_ACCOUNT_BYPASS_SECRET:-}"
export -n VERCEL_ACCOUNT_BYPASS_SECRET

fail() {
  echo "::error::$1"
  exit 1
}

if [[ -n "$bypass" && ! "$bypass" =~ ^[A-Za-z0-9_-]+$ ]]; then
  fail "Vercel protection bypass secret contains unsupported characters."
fi

fetch() {
  curl --fail --silent --show-error --proto '=https' --max-time 20 "$@"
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

# The secret goes through stdin, so no process list shows it. Vercel's sign-in page answers without the entry script.
portal_answers() {
  local config="" page
  if [[ -n "$bypass" ]]; then config="header = \"x-vercel-protection-bypass: $bypass\""; fi
  page="$(fetch --config - "${SITE_URL%/}/" <<< "$config")" || return 1
  [[ "$page" == *'"/assets/index-'*'.js"'* ]]
}

smoke convex_answers
smoke portal_answers
