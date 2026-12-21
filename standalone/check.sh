#!/usr/bin/env bash
# Runs docs/installation.md's quick start against the built image
# (`docker buildx bake`) on throwaway volumes: refused volumes and settings,
# first start and health, an encrypted bookmark that survives recreation and
# an upgrade, closed registration, a missing key, backup and restore into a
# fresh volume, a WebSocket and the client address through an HTTPS proxy,
# the dashboard's assets with every other host unreachable, and no managed
# service anywhere in the image. Needs Docker, curl, jq and the pnpm
# workspace installed (for the browser). Leaves nothing behind.
#
#   standalone/check.sh [screenshot directory]
#
# XENON_SYNC_IMAGE names the image to check (default xenon-sync:local).
# XENON_SYNC_PREVIOUS_IMAGE, when set, starts the installation on that image
# first, so recreating it on the checked one is the documented upgrade.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=${XENON_SYNC_IMAGE:-xenon-sync:local}
export XENON_SYNC_IMAGE=$image
previous=${XENON_SYNC_PREVIOUS_IMAGE:-}
project=xenon-sync-check-$$
export XENON_SYNC_PORT=${XENON_SYNC_PORT:-18080}
port=$XENON_SYNC_PORT
base=http://127.0.0.1:$port
api=$base/api/xenon/v1
data=${project}_xenon-sync-data
spare=$project-spare
restored=$project-restored
work=$(mktemp -d)
shots=${1:-$work/screenshots}
email=owner@example.test

compose() { docker compose -p "$project" -f "$root/docker-compose.standalone.yml" "$@"; }
restore() { docker compose -p "$restored" -f "$root/docker-compose.standalone.yml" "$@"; }
cleanup() {
    docker rm -f "$project-proxy" >/dev/null 2>&1 || true
    compose down -v --remove-orphans >/dev/null 2>&1 || true
    restore down -v --remove-orphans >/dev/null 2>&1 || true
    docker volume rm "$spare" >/dev/null 2>&1 || true
    [ ! -d "$work/xenon-sync-backup" ] || owner "$work/xenon-sync-backup" "$(id -u):$(id -g)" || true
    rm -rf "$work"
}
trap cleanup EXIT

pass() { echo "PASS  $*"; }
die() {
    echo "FAIL  $*" >&2
    exit 1
}
# Gives a host directory to an owner, as `sudo chown -R` would on a Linux host.
owner() {
    docker run --rm --user 0 -v "$1:/target" --entrypoint chown "$image" -R "$2" /target
}
# Runs the image as root on a volume, to set up or inspect it.
as_root() {
    local volume=$1
    shift
    docker run --rm --user 0 -v "$volume:/data" -v "$work:/out" --entrypoint sh "$image" -c "$*"
}
# The image refuses to start and says why.
refused() {
    local expected=$1 name=$2
    shift 2
    local container output
    container=$(docker run -d "$@" "$image")
    for _ in $(seq 30); do
        [ "$(docker inspect -f '{{.State.Running}}' "$container")" = false ] && break
        sleep 1
    done
    local state
    state=$(docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' "$container")
    output=$(docker logs "$container" 2>&1)
    docker rm -f "$container" >/dev/null
    case $state in "false 0" | true*) die "$name: started: $output" ;; esac
    grep -q "$expected" <<<"$output" || die "$name: $output"
    pass "refuses $name"
}
ready() {
    local url=$1
    for _ in $(seq 60); do
        curl -fsS "$url/readyz" >/dev/null 2>&1 && return
        sleep 1
    done
    compose logs --tail 20 >&2
    die "$url never became ready"
}
call() { curl -fsS -H 'content-type: application/json' -H 'x-protocol-version: 1' "$@"; }
uuid() { node -p 'crypto.randomUUID()'; }
# Clients derive these; the server takes any 32 bytes.
auth_key=$(node -p 'crypto.randomBytes(32).toString("base64url")')
recovery_key=$(node -p 'crypto.randomBytes(32).toString("base64url")')
approval_key=$(node -p 'crypto.randomBytes(32).toString("base64url")')

# --- refusals --------------------------------------------------------------
refused "mount a persistent volume" "a container without a volume"
docker volume create "$spare" >/dev/null
# Docker gives an empty volume the image's owner and mode, so this one keeps a file.
as_root "$spare" "touch /data/notes.txt && chown 10001 /data/notes.txt"
refused "neither empty nor" "a volume holding other files" -v "$spare:/data"
as_root "$spare" "chmod 755 /data"
refused "open to other users" "a volume other users can read" -v "$spare:/data"
as_root "$spare" "chmod 700 /data && chown 0:0 /data"
refused "not writable" "a volume the server cannot write" -v "$spare:/data"
refused "Leave DATABASE_URL unset" "another database" -e DATABASE_URL=postgres://xenonsync:secret@db/xenonsync

# --- first start -----------------------------------------------------------
XENON_SYNC_IMAGE=${previous:-$image} compose up -d --quiet-pull
ready "$base"
container=$(compose ps -q xenon-sync)
for _ in $(seq 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$container")" = healthy ] && break
    sleep 1
done
[ "$(docker inspect -f '{{.State.Health.Status}}' "$container")" = healthy ] || die "health check"
pass "first start on an empty volume is healthy"
[ "$(as_root "$data" "stat -c %a /data/secrets/jwt-signing-key /data/secrets/backup-encryption-key")" = $'600\n600' ] ||
    die "keys are not private"
pass "keys are created private in the volume"
curl -fsS "$base/devices" | grep -q '<div id="root">' || die "client route"
[ "$(call "$api/version" | jq .registrationEnabled)" = true ] || die "registration open"
pass "serves the dashboard and API from one origin"

# --- data --------------------------------------------------------------------
register='{"email":"'"$email"'","authKey":"'"$auth_key"'","kdfSalt":"AAECAwQFBgcICQoLDA0ODw","kdfParams":{"m":19456,"t":2,"p":1},"wrappedAk":"wrapped","recoveryAuthKey":"'"$recovery_key"'","recoveryWrappedAk":"recovery-wrapped","approvalPublicKey":"'"$approval_key"'"}'
call -X POST "$api/auth/register" -d "$register" >/dev/null
token=$(call -X POST "$api/devices/register" -d '{"email":"'"$email"'","authKey":"'"$auth_key"'","name":"Laptop"}' | jq -r .accessToken)
operation=$(uuid)
# The cross-client fixture's encrypted bookmark, as the extension made it.
bookmark=$(jq -c '.bookmark | {objectType, objectId, operationType, payload: .envelope}' "$root/web/src/vault/fixtures/extension-vectors.json")
call -X POST "$api/sync/operations" -H "authorization: Bearer $token" \
    -d "$(jq -c --arg id "$operation" '{operations: [{operationId: $id, deviceSequence: 1, lamportTimestamp: 1, encryptionVersion: 1} + .]}' <<<"$bookmark")" >/dev/null
point=$(uuid)
call -X POST "$api/restore-points" -H "authorization: Bearer $token" -d '{"id":"'"$point"'","kind":"manual","bookmarkCount":1,"encryptionVersion":1,"codec":"deflate-raw","envelope":{"v":2,"keyVersion":1,"alg":"A256GCM","nonce":"AAAAAAAAAAAAAAAA","ciphertext":"sealed-point"}}' >/dev/null
call -X PATCH "$api/sync/settings" -H "authorization: Bearer $token" -d '{"restorePointsAutomatic":false}' >/dev/null
[ -n "$(as_root "$data" "ls /data/files")" ] || die "the restore point is not in the file store"
# The restore point's envelope and the settings, as the device reads them.
kept() {
    local token=$1
    jq -cn --argjson point "$(call "$api/restore-points/$point" -H "authorization: Bearer $token")" \
        --argjson settings "$(call "$api/sync/settings" -H "authorization: Bearer $token")" \
        '{point: $point.envelope, automatic: $settings.restorePointsAutomatic}'
}
state() {
    local token=$1
    jq -cn --argjson changes "$(call "$api/sync/changes?cursor=0" -H "authorization: Bearer $token")" \
        --argjson kept "$(kept "$token")" '$kept + {operations: [$changes.operations[] | {operationId, objectType, objectId, operationType, payload}]}'
}
before=$(state "$token")
[ "$(jq -c '.operations[].operationId' <<<"$before")" = "\"$operation\"" ] || die "upload: $before"
node "$root/standalone/open-bookmark.mjs" "$(jq -c '.operations[0]' <<<"$before")" >/dev/null || die "the stored bookmark does not open"
pass "a device syncs the encrypted bookmark fixture, and it opens with the fixture's key"

# --- recreation, and the upgrade when a previous image is given ---------------------
compose up -d --force-recreate
ready "$base"
[ "$(state "$token")" = "$before" ] || die "after recreation: $(state "$token")"
call -X POST "$api/auth/login" -d '{"email":"'"$email"'","authKey":"'"$auth_key"'"}' >/dev/null
if [ -n "$previous" ]; then
    pass "upgrading from $previous keeps the account, device token, bookmark, files and settings"
else
    pass "recreation keeps the account, device token, bookmark, files and settings"
fi

# --- closed registration ----------------------------------------------------------
ALLOW_REGISTRATION=false compose up -d
ready "$base"
[ "$(call "$api/version" | jq .registrationEnabled)" = false ] || die "registration still open"
status=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -X POST "$api/auth/register" -d "${register/owner@/second@}")
[ "$status" = 403 ] || die "register answered $status"
pass "closed registration refuses new accounts"

# --- keys ------------------------------------------------------------------------
compose stop
as_root "$data" "mv /data/secrets/jwt-signing-key /data/aside"
compose run --rm -T xenon-sync >"$work/missing.log" 2>&1 && die "started without its key"
grep -q "jwt-signing-key is missing" "$work/missing.log" || die "missing key: $(cat "$work/missing.log")"
as_root "$data" "mv /data/aside /data/secrets/jwt-signing-key"
JWT_SIGNING_KEY=$(head -c 48 /dev/urandom | base64) compose run --rm -T -e JWT_SIGNING_KEY xenon-sync >"$work/differs.log" 2>&1 &&
    die "started with another key"
grep -q "differs from the key" "$work/differs.log" || die "other key: $(cat "$work/differs.log")"
pass "refuses a missing or replaced key"

# --- backup and restore into a fresh volume, with the documented commands ---------------
compose cp xenon-sync:/data/secrets "$work/xenon-sync-keys"
compose stop
compose run --rm -T xenon-sync backup-now >/dev/null
mkdir "$work/xenon-sync-backup"
compose cp xenon-sync:/data/backups "$work/xenon-sync-backup/"
compose cp xenon-sync:/data/files "$work/xenon-sync-backup/"
backup=$(cd "$work/xenon-sync-backup/backups" && ls -- *-manual.sqlite.zst.age)
echo '{"erasedAccounts":[],"revokedDevices":[],"retiredPasswords":[],"retiredRecoveryCodes":[]}' \
    >"$work/xenon-sync-backup/recovery.json"
# The guide's ownership step: the image's user reads the copy through a read-only mount.
owner "$work/xenon-sync-backup" 10001:10001
# A second project, whose volume does not exist yet.
(
    cd "$work"
    echo restore | restore run --rm -T -v "$PWD/xenon-sync-backup:/restore:ro" \
        -e JWT_SIGNING_KEY="$(cat xenon-sync-keys/jwt-signing-key)" \
        -e BACKUP_ENCRYPTION_KEY="$(cat xenon-sync-keys/backup-encryption-key)" \
        xenon-sync restore-backup "/restore/backups/$backup" >/dev/null
    restore run --rm -T -v "$PWD/xenon-sync-backup:/restore:ro" --entrypoint cp \
        xenon-sync -R /restore/files/. /data/files/
    restore run --rm -T -v "$PWD/xenon-sync-backup:/restore:ro" \
        xenon-sync reconcile-sqlite /restore/recovery.json >/dev/null
    XENON_SYNC_PORT=$((port + 1)) restore up -d
)
ready "http://127.0.0.1:$((port + 1))"
api=http://127.0.0.1:$((port + 1))/api/xenon/v1
token=$(call -X POST "$api/devices/register" -d '{"email":"'"$email"'","authKey":"'"$auth_key"'","name":"Restored"}' | jq -r .accessToken)
snapshot=$(call "$api/sync/snapshot" -H "authorization: Bearer $token")
restored_bookmark=$(jq -c --argjson b "$bookmark" '[.. | objects | select(.objectId? == $b.objectId and .payload?)][0] // empty' <<<"$snapshot")
[ -n "$restored_bookmark" ] || die "restored records: $snapshot"
node "$root/standalone/open-bookmark.mjs" "$(jq -c --argjson b "$bookmark" '$b + {payload: .payload}' <<<"$restored_bookmark")" >/dev/null ||
    die "the restored bookmark does not open"
[ "$(kept "$token")" = "$(jq -c 'del(.operations)' <<<"$before")" ] || die "restored point or settings: $(kept "$token")"
pass "a backup restores into a fresh volume"
api=$base/api/xenon/v1

# --- HTTPS proxy ------------------------------------------------------------------
compose up -d
ready "$base"
cat >"$work/Caddyfile" <<'EOF'
localhost {
    tls internal
    reverse_proxy xenon-sync:8080
}
EOF
docker run -d --name "$project-proxy" --network "${project}_default" -p "127.0.0.1:$((port + 2)):443" \
    -v "$work/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine >/dev/null
proxy=https://localhost:$((port + 2))
for _ in $(seq 30); do
    if curl -ksf "$proxy/readyz" >/dev/null; then break; fi
    sleep 1
done
curl -ksfI "$proxy/" | grep -qi '^strict-transport-security: max-age=31536000' || die "HSTS through the proxy"
token=$(call -X POST "$api/devices/register" -d '{"email":"'"$email"'","authKey":"'"$auth_key"'","name":"Proxy"}' | jq -r .accessToken)
NODE_TLS_REJECT_UNAUTHORIZED=0 node -e '
const socket = new WebSocket(process.argv[1]);
const timer = setTimeout(() => { console.error("no reply"); process.exit(1); }, 10000);
socket.onopen = () => socket.send(process.argv[2]);
socket.onmessage = (event) => { clearTimeout(timer); console.log(event.data); process.exit(JSON.parse(event.data).type === "connected" ? 0 : 1); };
socket.onerror = (event) => { console.error(event.message ?? "error"); process.exit(1); };
' "wss://localhost:$((port + 2))/api/xenon/v1/ws" "$token" >/dev/null 2>&1 || die "WebSocket through the proxy"
pass "the HTTPS proxy forwards the WebSocket and the HSTS header"
# Caddy sets no X-Real-IP, so a client's own one reaches the server. The server
# must key on the address Caddy appended to X-Forwarded-For instead.
limited=
for i in $(seq 8); do
    status=$(curl -ks -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
        -H "x-real-ip: 198.51.100.$i" -X POST "$proxy/api/xenon/v1/auth/register" -d "${register/owner@/proxy$i@}")
    if [ "$status" = 429 ]; then limited=1; fi
done
[ -n "$limited" ] || die "registrations with a rotating X-Real-IP were never rate limited"
pass "the rate limiter ignores a client's X-Real-IP behind the proxy"

# --- dashboard assets ------------------------------------------------------------------
node "$root/standalone/check-assets.mjs" "$base" "$shots" >/dev/null || die "dashboard assets"
pass "dashboard styles, fonts and images load from the origin alone; the design manifest matches the pin"

# --- independence from the managed service ------------------------------------------
"$root/standalone/no-managed-hosts.sh" "$image" || die "the image names a managed service"
pass "the image names no managed Xenon service, Convex, Vercel, Resend or PostHog host"
