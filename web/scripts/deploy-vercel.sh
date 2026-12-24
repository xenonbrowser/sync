#!/usr/bin/env bash
# The account portal's build on Vercel (`buildCommand` in web/vercel.json): deploys the environment's Convex backend
# and builds the portal, in an order where a failed step changes nothing after it. Vercel's environment supplies the
# deploy keys (docs/deployment.md, "Account portal").
set -euo pipefail

self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy-vercel.sh"
hosted="$(dirname "$self")/../../hosted"

# `--check-build-environment` is missing from Convex's help. Without it the CLI refuses a production-type deployment
# in a Vercel build that is not a production one, and staging's deployment is of that type.
convex_deploy() { # path to the CLI, further options
  "$1" deploy --codegen disable --typecheck disable --check-build-environment disable "${@:2}"
}

# Convex runs this as `--cmd`, before it pushes the account service. The account service writes to the ledger, so the
# ledger goes first.
if [[ "${1:-}" == before-service ]]; then
  env -u CONVEX_DEPLOY_KEY -u CONVEX_LEDGER_DEPLOY_KEY pnpm --dir "$hosted/../web" run build:hosted
  if [[ -n "${CONVEX_LEDGER_DEPLOY_KEY:-}" ]]; then
    export CONVEX_DEPLOY_KEY="$CONVEX_LEDGER_DEPLOY_KEY"
    unset CONVEX_LEDGER_DEPLOY_KEY
    cd "$hosted/ledger"
    convex_deploy ../node_modules/.bin/convex
  fi
  exit
fi

: "${CONVEX_DEPLOY_KEY:?}"
# The ledger holds the deletion records a restore depends on, so its functions never go to the account deployment.
ledger_key="${CONVEX_LEDGER_DEPLOY_KEY:-}"
if [[ "$ledger_key" == project:* || "${ledger_key%%|*}" == "${CONVEX_DEPLOY_KEY%%|*}" ]]; then
  echo "CONVEX_LEDGER_DEPLOY_KEY must be a deployment key of the ledger's own deployment." >&2
  exit 1
fi

cd "$hosted"
env -u CONVEX_DEPLOY_KEY -u CONVEX_LEDGER_DEPLOY_KEY node_modules/.bin/tsc --noEmit
if [[ -n "$ledger_key" ]]; then
  env -u CONVEX_DEPLOY_KEY -u CONVEX_LEDGER_DEPLOY_KEY node_modules/.bin/tsc --noEmit -p ledger/convex/tsconfig.json
fi
# The portal keeps a live connection to the deployment, whose address Convex gives the command.
convex_deploy node_modules/.bin/convex --cmd-url-env-var-name VITE_XENON_DEPLOYMENT_URL \
  --cmd "bash '$self' before-service"
