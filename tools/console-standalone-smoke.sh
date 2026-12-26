#!/bin/bash
# Verify the deployable Next.js standalone bundle, including request-time
# imports that `next build` alone does not execute.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

standalone_src=dist/apps/console/.next/standalone
if [ ! -f "$standalone_src/apps/console/server.js" ]; then
  echo "No standalone bundle at $standalone_src; run ./tools/nx run @agent-lcars/console:bundle first." >&2
  exit 1
fi

shopt -s nullglob
proto_files=(
  "$standalone_src"/node_modules/.pnpm/@google-cloud+tasks@*/node_modules/@google-cloud/tasks/build/protos/protos.json
)
if [ "${#proto_files[@]}" -ne 1 ]; then
  echo "Expected exactly one Cloud Tasks protos.json in the standalone bundle; found ${#proto_files[@]}." >&2
  exit 1
fi

if ! diff -r apps/console/builtin-jobs "$standalone_src/apps/console/builtin-jobs"; then
  echo "The standalone bundle does not carry the built-in jobs." >&2
  exit 1
fi

smoke_dir="$(mktemp -d)"
server_pid=''
stop_server() {
  if [ -n "$server_pid" ]; then
    kill "$server_pid" 2>/dev/null || true
    for _ in {1..20}; do
      if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
      sleep 0.1
    done
    kill -KILL "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    server_pid=''
  fi
}
cleanup() {
  stop_server
  rm -rf "$smoke_dir"
}
trap cleanup EXIT

# Boot a copy of the bundle from outside the repository. Run in place, Node's
# module resolution walks up from dist/ into the workspace node_modules, so a
# package that the standalone trace failed to copy (a dynamic require, or a
# serverExternalPackages entry) still loads and the smoke passes while the
# deployed artifact crashes. App Hosting ships only the standalone directory,
# so the copy is what production actually runs.
repo_root="$(pwd -P)"
case "$(cd "$smoke_dir" && pwd -P)/" in
  "$repo_root"/*)
    echo "Smoke directory $smoke_dir is inside the repository; set TMPDIR outside $repo_root." >&2
    exit 1
    ;;
esac
cp -a "$standalone_src" "$smoke_dir/standalone"

# The webhook probe below only loads the modules that route touches. Load
# every external package the server chunks reference as well, so a package
# missing from the trace fails here rather than on its first production route.
copied_server_dir="$smoke_dir/standalone/dist/apps/console/.next/server"
cp tools/console-standalone-externals.mjs "$copied_server_dir/"
timeout 60 env -u NODE_PATH node "$copied_server_dir/console-standalone-externals.mjs"

# Generate an unregistered key solely for the boot parser; never persist it.
smoke_app_key="$(node -e 'process.stdout.write(require("node:crypto").generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey)')"

# Next's generated standalone launcher does not support PORT=0. Retry only
# confirmed bind collisions, with one shared startup budget across candidates.
startup_deadline=$((SECONDS + 30))
status=''
for attempt in {1..5}; do
  smoke_port="$((43000 + RANDOM % 10000))"
  smoke_url="http://127.0.0.1:${smoke_port}"
  env -u NODE_PATH \
AGENT_LCARS_APP_CLIENT_ID=standalone-smoke-app \
AGENT_LCARS_APP_PRIVATE_KEY="$smoke_app_key" \
AGENT_LCARS_WORK_AUDIENCE=agent-lcars-work \
QUICK_TASK_EVIDENCE_BUCKET=standalone-smoke-evidence \
PORT="$smoke_port" \
HOSTNAME=127.0.0.1 \
AUTH_URL="$smoke_url" \
AUTH_SECRET=standalone-smoke-auth-secret \
AUTH_GITHUB_ID=standalone-smoke-client \
AUTH_GITHUB_SECRET=standalone-smoke-client-secret \
AGENT_LCARS_WEBHOOK_SECRET=standalone-smoke-webhook-secret \
PROJECT_ID=standalone-smoke \
AGENT_LCARS_WEBHOOK_QUEUE_LOCATION=us-central1 \
AGENT_LCARS_WEBHOOK_QUEUE=standalone-smoke \
DISPATCH_FIRESTORE_DATABASE_ID=standalone-smoke \
AGENT_LCARS_ADMIN_GITHUB_LOGIN=standalone-smoke \
AGENT_LCARS_CONSOLE_URL="$smoke_url" \
AGENT_LCARS_ARTIFACT_SHARE_BASE_URL="$smoke_url/standalone-smoke-share" \
AGENT_LCARS_CONTROL_PLANE_REPOSITORY=standalone-smoke/standalone-smoke \
AGENT_LCARS_CONTROL_PLANE_REPOSITORIES=standalone-smoke/standalone-smoke \
AGENT_LCARS_WATCHED_REPOS='[{"owner":"standalone-smoke","name":"standalone-smoke","alias":"standalone-smoke"}]' \
AGENT_LCARS_CODEX_CENTRAL_AUTH_OBJECT=standalone-smoke/standalone-smoke/auth.json \
node "$smoke_dir/standalone/apps/console/server.js" \
  >"$smoke_dir/server.log" 2>&1 &
server_pid=$!

  while [ "$SECONDS" -lt "$startup_deadline" ]; do
    if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
    # An unrelated listener can return 401 while our child has not bound its
    # port. Probe only after this attempt's own Next readiness signal.
    if grep -q 'Ready in ' "$smoke_dir/server.log"; then
      if status="$(curl --silent --connect-timeout 1 --max-time 2 \
        --output "$smoke_dir/response.json" \
        --write-out '%{http_code}' \
        --request POST \
        --header 'Content-Type: application/json' \
        --header 'X-GitHub-Event: ping' \
        --header 'X-GitHub-Delivery: 00000000-0000-4000-8000-000000000000' \
        --header 'X-Hub-Signature-256: sha256=invalid' \
        --data '{"zen":"standalone-smoke"}' \
        "$smoke_url/api/control-plane/webhook")"; then
        if [ "$status" = 401 ] && kill -0 "$server_pid" 2>/dev/null; then break; fi
      fi
      status=''
    fi
    sleep 1
  done
  if [ "$status" = 401 ]; then break; fi
  if ! kill -0 "$server_pid" 2>/dev/null &&
    grep -Fq "listen EADDRINUSE: address already in use 127.0.0.1:${smoke_port}" "$smoke_dir/server.log" &&
    [ "$attempt" -lt 5 ] && [ "$SECONDS" -lt "$startup_deadline" ]; then
    echo "Standalone smoke port occupied; retrying owned boot ($attempt/5)."
    stop_server
    continue
  fi
  break
done

if [ "$status" != 401 ] || ! kill -0 "$server_pid" 2>/dev/null; then
  echo "Standalone webhook smoke expected HTTP 401; received ${status:-no response}." >&2
  sed -n '1,120p' "$smoke_dir/server.log" >&2
  exit 1
fi

echo 'Standalone webhook bundle, booted from an isolated copy, loaded its traced dependencies and rejected the invalid signature (HTTP 401).'
