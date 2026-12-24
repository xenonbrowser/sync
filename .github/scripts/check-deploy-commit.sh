#!/usr/bin/env bash
# Refuses to deploy anything but a full commit SHA on the default branch, and with --staged also a commit staging has
# not deployed. The checks are those of "Hosted staging and production deployments" in MaudeCode/.github's RELEASES.md.
#
# Usage: SHA=<commit> DEFAULT_BRANCH=main GH_TOKEN=... .github/scripts/check-deploy-commit.sh [--staged]
set -euo pipefail

if [[ "$GITHUB_REF" != "refs/heads/$DEFAULT_BRANCH" ]]; then
  echo "::error::Run this workflow on $DEFAULT_BRANCH, not $GITHUB_REF."
  exit 1
fi
if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::sha must be a full 40-character commit SHA."
  exit 1
fi
status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$SHA...$DEFAULT_BRANCH?per_page=1" --jq .status || true)"
if [[ "$status" != ahead && "$status" != identical ]]; then
  echo "::error::$SHA is not a commit on $DEFAULT_BRANCH."
  exit 1
fi
[[ "${1:-}" == --staged ]] || exit 0

export SHA # for the jq filter
runs="$(gh api --method GET --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/deploy-staging.yml/runs" \
  -f branch="$DEFAULT_BRANCH" -f status=success -F per_page=100 \
  --jq '.workflow_runs[] | select(.display_title == "Deploy Staging \(env.SHA)") | .id')"
for run in $runs; do
  # A run that skipped for want of credentials succeeded too, and deployed nothing.
  deployed="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs" \
    --jq 'any(.jobs[]; .name == "Deploy Staging" and .conclusion == "success")')"
  if [[ "$deployed" == true ]]; then
    echo "Staging deployed $SHA in run $run."
    exit 0
  fi
done
echo "::error::Staging has not deployed $SHA. Dispatch deploy-staging.yml with it first."
exit 1
