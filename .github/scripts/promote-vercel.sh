#!/usr/bin/env bash
# Has Vercel rebuild a commit's staging deployment for production, and waits until production's address serves it.
# "Promoting a staging deployment" in RELEASES.md of MaudeCode/.github is its source.
#
# Usage: SHA=<commit> SITE_URL=... VERCEL_ORG_ID=... VERCEL_PROJECT_ID=... VERCEL_TOKEN=... .github/scripts/promote-vercel.sh
set -euo pipefail

: "${SHA:?}" "${SITE_URL:?}" "${VERCEL_ORG_ID:?}" "${VERCEL_PROJECT_ID:?}" "${VERCEL_TOKEN:?}"

found="$(vercel list --environment staging --status READY --meta "githubCommitSha=$SHA" --json)"
# Vercel ignores the filter when the project has no environment of that name, so check each result's.
staging="$(jq -r '[.deployments[] | select(.customEnvironment.slug == "staging")]
  | max_by(.createdAt) | .id // empty' <<< "$found")"
if [[ -z "$staging" ]]; then
  echo "::error::Vercel has no ready staging deployment of $SHA. Dispatch deploy-staging.yml with it first."
  exit 1
fi
promoted="$(vercel promote "$staging" --yes --json)"
production="$(jq -er .deployment.id <<< "$promoted")"
echo "Vercel is building $production from $staging."
vercel inspect "$production" --wait --timeout 20m
# The address can move to the new deployment a moment after its build is ready.
for _ in {1..12}; do
  serving="$(vercel inspect "$SITE_URL" --json | jq -r .id)"
  if [[ "$serving" == "$production" ]]; then exit 0; fi
  sleep 10
done
echo "::error::$SITE_URL still serves $serving. After an Instant Rollback, run: vercel promote $production"
exit 1
