#!/usr/bin/env bash
# The image applies hindsight-deepen.patch to the Hindsight client's staged
# runtime, which is a copy of the locked npm package's dist/. PR checks never
# build the image, so without this a Renovate release the patch no longer fits
# would pass review and first fail in the image build after merge, stalling
# runner-image publication. Fetch exactly the locked tarball, verify it against
# the lockfile's integrity, and check the patch applies.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lock="$here/runtime-clis/package-lock.json"
name="@vectorize-io/hindsight-coding-agents"

fail_test() {
  echo "FAIL: $*" >&2
  exit 1
}

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

resolved="$(jq -er --arg n "node_modules/$name" '.packages[$n].resolved' "$lock")" ||
  fail_test "$name is not in runtime-clis/package-lock.json"
integrity="$(jq -er --arg n "node_modules/$name" '.packages[$n].integrity' "$lock")"
[[ "$integrity" == sha512-* ]] || fail_test "unexpected integrity format: $integrity"

curl -fsSL --retry 3 -o "$tmp/package.tgz" "$resolved"
actual="sha512-$(openssl dgst -sha512 -binary "$tmp/package.tgz" | base64 -w0)"
[[ "$actual" == "$integrity" ]] ||
  fail_test "downloaded $resolved does not match the lockfile integrity"

tar -xzf "$tmp/package.tgz" -C "$tmp"
for file in deepen.js mcp-server.js; do
  [[ -f "$tmp/package/dist/$file" ]] || fail_test "locked package has no dist/$file"
done

git -C "$tmp/package/dist" apply --check "$here/hindsight-deepen.patch" ||
  fail_test "hindsight-deepen.patch does not apply to the locked $name; regenerate it against this release"
git -C "$tmp/package/dist" apply "$here/hindsight-deepen.patch"
for file in deepen.js mcp-server.js; do
  node --check "$tmp/package/dist/$file" ||
    fail_test "patched $file does not parse"
done

echo "hindsight-deepen-patch.test.sh: patch applies to the locked $(jq -r --arg n "node_modules/$name" '.packages[$n].version' "$lock")"
