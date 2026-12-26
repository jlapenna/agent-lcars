#!/usr/bin/env bash
# Regression test for #4371: a type error must not pass because Nx restored an
# upstream project's cached declarations.
#
# Nx restores cached files with their original modification times. `tsc --build`
# compares those times with a dependent project's own .tsbuildinfo, so a
# restored declaration can look older than output built from different source,
# and tsc then compiles nothing. tools/nx removes leftover .tsbuildinfo files
# before it starts Nx to prevent that.
#
# This replays the failure through the real tools/nx in a scratch workspace that
# uses this repository's nx.json defaults, then checks that nothing tracked here
# starts Nx or `tsc --build` without tools/nx.
set -euo pipefail

REPO="$(git rev-parse --show-toplevel)"
TEST_DIR="$(mktemp -d)"
FIXTURE="$TEST_DIR/fixture"
trap 'rm -rf -- "$TEST_DIR"' EXIT

fail() {
  echo "FAIL: $1" >&2
  [ -z "${2:-}" ] || cat "$2" >&2
  exit 1
}

run_nx() {
  (
    cd "$FIXTURE"
    env -i PATH="$TEST_DIR/bin:$REPO/node_modules/.bin:$PATH" HOME="$HOME" \
      NX_CACHE_DIRECTORY="$TEST_DIR/cache" \
      NX_WORKSPACE_DATA_DIRECTORY="$TEST_DIR/data" \
      NX_SKIP_REMOTE_CACHE=true NX_DAEMON=false NX_TUI=false \
      ./tools/nx "$@"
  )
}

mkdir -p "$FIXTURE"/libs/{up,down}/src
mkdir "$FIXTURE/tools"
cp "$REPO"/tools/{nx,nx-native-file-cache.sh,nx-workstation-lock.sh} "$FIXTURE/tools/"
# Link each package, and allow pnpm only to start repo-nx. A real pnpm would
# treat the fixture as an outdated install and could delete packages from this
# checkout through a linked node_modules.
mkdir "$FIXTURE/node_modules" "$TEST_DIR/bin"
find "$REPO/node_modules" -mindepth 1 -maxdepth 1 -exec ln -s -t "$FIXTURE/node_modules" {} +
cat >"$TEST_DIR/bin/pnpm" <<EOS
#!/usr/bin/env bash
[ "\$1 \$2" = 'exec repo-nx' ] || { echo "unexpected pnpm \$*" >&2; exit 1; }
shift 2
exec "$REPO/node_modules/.bin/repo-nx" "\$@"
EOS
chmod +x "$TEST_DIR/bin/pnpm"
# As in this repository, build output must not feed Nx cache keys. Without this,
# the result depends on the global gitignore of whoever runs the test.
printf '%s\n' node_modules dist '*.tsbuildinfo' >"$FIXTURE/.gitignore"
echo '{"name":"fixture","version":"0.0.0","private":true,"workspaces":["libs/*"],"devDependencies":{"typescript":"*"}}' \
  >"$FIXTURE/package.json"
# Nx hashes the compiler version, which it reads from a lock file.
jq -n --arg version "$(jq -r .version "$REPO/node_modules/typescript/package.json")" \
  '{name: "fixture", version: "0.0.0", lockfileVersion: 3, packages: {
    "": {name: "fixture", devDependencies: {typescript: "*"}},
    "node_modules/typescript": {version: $version}}}' >"$FIXTURE/package-lock.json"
jq '{sync: {disabledTaskSyncGenerators: ["@nx/js:typescript-sync"]},
     namedInputs, targetDefaults: (.targetDefaults | {typecheck, build}),
     plugins: [.plugins[] | select(.plugin? == "@nx/js/typescript")]}' \
  "$REPO/nx.json" >"$FIXTURE/nx.json"
echo '{"compilerOptions":{"composite":true,"declaration":true,"strict":true,"module":"nodenext","moduleResolution":"nodenext","target":"es2022","types":[]}}' \
  >"$FIXTURE/tsconfig.base.json"
# Nx infers `tsc --build` tasks only in a workspace with this root layout.
echo '{"extends":"./tsconfig.base.json","files":[],"references":[{"path":"./libs/up"},{"path":"./libs/down"}]}' \
  >"$FIXTURE/tsconfig.json"
for lib in up down; do
  references='[]'
  upstream='[]'
  if [ "$lib" = down ]; then
    references='[{"path":"../up/tsconfig.lib.json"}]'
    upstream='["up"]'
  fi
  jq -n --arg name "$lib" --argjson upstream "$upstream" '{name: $name,
    version: "0.0.0", type: "module", nx: {implicitDependencies: $upstream},
    exports: {".": {types: "./dist/index.d.ts", default: "./dist/index.js"}}}' \
    >"$FIXTURE/libs/$lib/package.json"
  echo '{"extends":"../../tsconfig.base.json","files":[],"include":[],"references":[{"path":"./tsconfig.lib.json"}]}' \
    >"$FIXTURE/libs/$lib/tsconfig.json"
  jq -n --argjson references "$references" '{extends: "../../tsconfig.base.json",
    compilerOptions: {rootDir: "src", outDir: "dist",
      tsBuildInfoFile: "dist/tsconfig.lib.tsbuildinfo"},
    include: ["src/**/*.ts"], references: $references}' \
    >"$FIXTURE/libs/$lib/tsconfig.lib.json"
done
cat >"$FIXTURE/libs/down/src/index.ts" <<'EOS'
import { type Name } from '../../up/dist/index.js';
export const labels: Record<Name, string> = { a: 'A' };
EOS
good() { echo "export type Name = 'a';" >"$FIXTURE/libs/up/src/index.ts"; }
broken() { echo "export type Name = 'a' | 'b';" >"$FIXTURE/libs/up/src/index.ts"; }
clean() { rm -rf "$FIXTURE"/libs/*/dist; }

LOG="$TEST_DIR/run.log"

# Cache the upstream declarations that break the dependent project.
broken
run_nx run up:build >"$LOG" 2>&1 || fail 'the upstream project should build' "$LOG"
clean
sleep 1.1

# Leave newer output from good source, as a long-lived worktree has.
good
run_nx run down:typecheck >"$LOG" 2>&1 || fail 'good source should pass' "$LOG"

broken
if run_nx run down:typecheck >"$LOG" 2>&1; then
  fail 'a type error passed after its upstream was restored from the cache' "$LOG"
fi
grep -q 'TS2741' "$LOG" || fail 'expected the missing-property type error' "$LOG"
grep -Eq 'up:build.*cache|existing outputs match' "$LOG" ||
  fail 'the upstream was not restored from the cache, so this proved nothing' "$LOG"

clean
if run_nx run down:typecheck >"$LOG" 2>&1; then
  fail 'a clean checkout replayed a false pass' "$LOG"
fi
echo 'ok: a restored upstream cannot hide a type error'

# Reads `file:line:text` and prints the lines that bypass tools/nx.
bypasses() {
  grep -vE '^[^:]+:[0-9]+:[[:space:]]*(#|//|\*|"//)' |
    grep -E '(^|[^/[:alnum:]_.-])nx (run|run-many|affected|exec|build|test|lint|typecheck)\b|\.bin/nx\b|\brepo-nx\b|\btsc (--build|-b)\b' || true
}

planted='a.yml:1:  run: pnpm exec nx run-many -t typecheck
b.sh:2:npx nx affected -t typecheck
c.sh:3:./node_modules/.bin/nx typecheck work
d.sh:4:pnpm exec repo-nx run-many -t typecheck
e.json:5:  "tsc": "tsc --build",
f.sh:6:./tools/nx run-many -t typecheck
g.sh:7:# nx run-many in a comment'
[ "$(bypasses <<<"$planted" | wc -l)" -eq 5 ] || fail 'the bypass check no longer finds planted calls'

# Excluded: tools/nx itself, tests that run Nx in scratch workspaces, and
# project.json files, whose commands Nx runs.
git -C "$REPO" grep -nIE 'nx|tsc' -- .github .githooks .husky package.json \
  '*/package.json' '*.sh' '*.yml' '*.yaml' '*Dockerfile*' 'tools/*' \
  ':!tools/nx' ':!*.test.*' ':!*project.json' ':!*.md' ':!*pnpm-lock.yaml' |
  bypasses >"$LOG"
[ ! -s "$LOG" ] || fail 'run these through ./tools/nx instead:' "$LOG"
echo 'ok: every tracked Nx call goes through tools/nx'
