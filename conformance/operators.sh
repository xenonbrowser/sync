#!/usr/bin/env bash
# Sets Xenon Sync up from both operator guides in docs/installation.md, on
# throwaway volumes, and runs the two-client scenario (conformance/clients.mjs)
# against each installation (docs/readiness.md):
#
#   quick-start       the one-container SQLite quick start: standalone/check.sh,
#                     then a fresh installation of the same image
#   compose-postgres  option B, Docker Compose with PostgreSQL built from this
#                     checkout, configured with the guide's own commands
#
# Each guide also checks that public registration closes and that its images
# name no managed service. Writes <evidence directory>/<guide>.json and exits 1
# when a guide failed. Needs Docker, curl, jq, openssl and the pnpm workspace
# installed. Leaves nothing behind.
#
#   conformance/operators.sh <evidence directory>
#
# XENON_SYNC_IMAGE names the quick start's image (default xenon-sync:local, as
# `docker buildx bake` builds it). XENON_CONFORMANCE_REVISION names the revision
# under test (default: the checkout's HEAD).
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?usage: conformance/operators.sh <evidence directory>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
image=${XENON_SYNC_IMAGE:-xenon-sync:local}
revision=${XENON_CONFORMANCE_REVISION:-$(git -C "$root" rev-parse HEAD)}
# Small enough for the scenario to fill one account's storage quickly.
quota=65536
port=${XENON_SYNC_PORT:-18280}
# The guides' settings come from their own files, never from this shell's environment:
# every setting .env.example names or either Compose file reads. The image and port are kept above.
# shellcheck disable=SC2046 # one name per word
unset $( (grep -ohE '^[A-Z_][A-Z0-9_]*' "$root/.env.example" &&
    grep -ohE '\$\{[A-Z_][A-Z0-9_]*' "$root/docker-compose.yml" "$root/docker-compose.standalone.yml" | cut -c3-) | sort -u)
work=$(mktemp -d)
quick_project=xenon-readiness-quick-$$
compose_project=xenon-readiness-compose-$$
# Each installation comes down through its own Compose files, so its named volumes go with it.
cleanup() {
    quick down -v --remove-orphans >/dev/null 2>&1 || true
    stack down -v --remove-orphans >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT

ready() {
    for _ in $(seq 120); do
        curl -fsS "$1/api/xenon/v1/version" >/dev/null 2>&1 && return
        sleep 1
    done
    echo "$1 never became ready" >&2
    return 1
}

# Appends one check to the guide's record; the guide fails when any check does.
record() {
    local id=$1 result=$2 detail=${3:-}
    jq -nc --arg id "$id" --arg result "$result" --arg detail "$detail" \
        '{id: $id, result: $result} + (if $detail == "" then {} else {detail: $detail} end)' >>"$work/$guide.checks"
    echo "$(tr '[:lower:]' '[:upper:]' <<<"$result")  $guide $id${detail:+: $detail}"
}
# Runs the scenario against an origin and records each of its checks.
clients() {
    local result
    result=$(node "$root/conformance/clients.mjs" "$1" --quota "$quota" 2>&1) || true
    if ! jq -e '.checks | length > 0' <<<"$result" >/dev/null 2>&1; then
        record clients failed "no result: $(tail -1 <<<"$result")"
        return
    fi
    jq -c '.checks[]' <<<"$result" >>"$work/$guide.checks"
    jq -c '.server // empty' <<<"$result" >"$work/$guide.server"
    jq -r '.checks[] | "\(.result | ascii_upcase)  '"$guide"' \(.id)\(if .detail then ": \(.detail)" else "" end)"' <<<"$result"
}
# Closes registration the way the guide says, and checks that the server refuses a new account.
closes_registration() {
    local origin=$1 key status
    [ "$(curl -fsS "$origin/api/xenon/v1/version" | jq .registrationEnabled)" = false ] || return 1
    # A well-formed request, so only the registration switch can refuse it.
    key=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
    status=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H 'x-protocol-version: 1' \
        -X POST "$origin/api/xenon/v1/auth/register" -d "$(jq -nc --arg key "$key" '{email: "closed@example.test",
            authKey: $key, kdfSalt: "AAECAwQFBgcICQoLDA0ODw", kdfParams: {m: 19456, t: 2, p: 1}, wrappedAk: "wrapped",
            recoveryAuthKey: $key, recoveryWrappedAk: "recovery-wrapped", approvalPublicKey: $key}')")
    [ "$status" = 403 ]
}
# Records a guide's own failure, keeps its log next to the evidence and shows its end.
guide_failed() {
    cp "$work/$guide.log" "$out/$guide.log"
    tail -40 "$work/$guide.log" >&2
    record guide failed "$( (grep -E '^FAIL' "$work/$guide.log" || grep -v '^[[:space:]]*$' "$work/$guide.log") | tail -1)"
}
finish() {
    jq -n --arg guide "$guide" --arg revision "$revision" --arg image "$1" \
        --slurpfile checks "$work/$guide.checks" --slurpfile server "$work/$guide.server" \
        '{schema: 1, guide: $guide, revision: $revision, image: $image, server: ($server[0] // null), checks: $checks}' \
        >"$out/$guide.json"
}

# The ID of the image under test: the evidence names it, and a tag moved during the run fails the guide.
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }

# --- quick start ----------------------------------------------------------------
guide=quick-start
: >"$work/$guide.checks"
: >"$work/$guide.server"
tested=$(image_id "$image") || tested=""
if XENON_SYNC_IMAGE=$image XENON_SYNC_PORT=$port "$root/standalone/check.sh" "$work/screenshots" >"$work/$guide.log" 2>&1; then
    record guide passed
else
    guide_failed
fi
cat >"$work/quota.yml" <<EOF
services:
  xenon-sync:
    environment:
      MAX_ACCOUNT_STORAGE_BYTES: "$quota"
EOF
quick() {
    XENON_SYNC_IMAGE=$image XENON_SYNC_PORT=$((port + 10)) \
        docker compose -p "$quick_project" -f "$root/docker-compose.standalone.yml" -f "$work/quota.yml" "$@"
}
origin=http://127.0.0.1:$((port + 10))
if quick up -d --quiet-pull >/dev/null 2>&1 && ready "$origin"; then
    clients "$origin"
    if ALLOW_REGISTRATION=false quick up -d >/dev/null 2>&1 && ready "$origin" && closes_registration "$origin"; then
        record registration-closed passed
    else
        record registration-closed failed "ALLOW_REGISTRATION=false left registration open"
    fi
else
    record clients failed "the installation did not start"
fi
if "$root/standalone/no-managed-hosts.sh" "$image" 2>"$work/managed.log"; then
    record no-managed-hosts passed
else
    record no-managed-hosts failed "$(cat "$work/managed.log")"
fi
if [ -z "$tested" ]; then
    record image failed "no image $image"
elif [ "$(image_id "$image")" != "$tested" ]; then
    record image failed "$image changed during the run"
else
    record image passed
fi
finish "$tested"

# --- Docker Compose with PostgreSQL, built from this checkout (option B) ----------
guide=compose-postgres
: >"$work/$guide.checks"
: >"$work/$guide.server"
# The guide's configuration command, writing to a scratch file instead of the checkout's .env.
(
    set -eC
    umask 077
    password=$(openssl rand -hex 32)
    signing_key=$(openssl rand -base64 48)
    sed -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$password|" \
        -e "s|^JWT_SIGNING_KEY=.*|JWT_SIGNING_KEY=$signing_key|" "$root/.env.example" >"$work/.env"
)
# Then the two settings this run changes: the storage cap and a loopback-only port.
sed -i.orig -e "s|^MAX_ACCOUNT_STORAGE_BYTES=.*|MAX_ACCOUNT_STORAGE_BYTES=$quota|" \
    -e "s|^WEB_PORT=.*|WEB_PORT=127.0.0.1:$((port + 20))|" "$work/.env"
stack() { docker compose -p "$compose_project" -f "$root/docker-compose.yml" --env-file "$work/.env" "$@"; }
origin=http://127.0.0.1:$((port + 20))
if stack up -d --build >"$work/$guide.log" 2>&1 && ready "$origin"; then
    record guide passed
    clients "$origin"
    if ALLOW_REGISTRATION=false stack up -d >/dev/null 2>&1 && ready "$origin" && closes_registration "$origin"; then
        record registration-closed passed
    else
        record registration-closed failed "ALLOW_REGISTRATION=false left registration open"
    fi
    images=() missing=()
    for service in server web; do
        if id=$(docker inspect -f '{{.Image}}' "$(stack ps -q "$service")" 2>/dev/null); then
            images+=("$id")
        else
            missing+=("$service")
        fi
    done
    if [ ${#missing[@]} = 0 ]; then
        record image passed
    else
        record image failed "no running ${missing[*]} container"
    fi
    if [ ${#images[@]} = 2 ] && "$root/standalone/no-managed-hosts.sh" "${images[@]}" 2>"$work/managed.log"; then
        record no-managed-hosts passed
    else
        record no-managed-hosts failed "$(cat "$work/managed.log" 2>/dev/null)"
    fi
    finish "${images[*]}"
else
    guide_failed
    finish ""
fi

failed=$(jq -s '[.[].checks[] | select(.result != "passed")] | length' "$out"/*.json)
[ "$failed" = 0 ] || {
    echo "$failed operator guide checks failed" >&2
    exit 1
}
echo "Both operator guides pass"
