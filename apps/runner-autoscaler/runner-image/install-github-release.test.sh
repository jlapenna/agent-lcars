#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=install-github-release.sh
source "$here/install-github-release.sh"

fail_test() {
  echo "FAIL: $*" >&2
  exit 1
}

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

# Distinct fixture digests catch swapped platform selection independently of
# whichever vendor release Renovate currently locks.
amd="$(printf 'a%.0s' {1..64})"
arm="$(printf 'b%.0s' {1..64})"
jq -n --arg amd "$amd" --arg arm "$arm" '{releases: [
  {repository:"o/tool",version:"v9.8.7",asset:"tool_{version}_x64.tar.gz",sha256:$amd,architecture:"amd64",member:"tool-v{version}/tool"},
  {repository:"o/tool",version:"v9.8.7",asset:"tool_{version}_arm64.tar.gz",sha256:$arm,architecture:"arm64",member:"tool-v{version}/tool"}
]}' > "$tmp/releases.json"

[[ "$(select_release o/tool 9.8.7 amd64 "$tmp/releases.json")" == \
  "v9.8.7"$'\t'"tool_9.8.7_x64.tar.gz"$'\t'"$amd"$'\t'"tool-v9.8.7/tool" ]] ||
  fail_test 'wrong reviewed release selection for amd64'
[[ "$(select_release o/tool v9.8.7 arm64 "$tmp/releases.json" | cut -f3)" == "$arm" ]] ||
  fail_test 'wrong reviewed release selection for arm64'
(select_release o/tool 9.8.7 ppc64le "$tmp/releases.json") >/dev/null 2>&1 &&
  fail_test 'unsupported target architecture was accepted'
(select_release o/tool 9.8.8 amd64 "$tmp/releases.json") >/dev/null 2>&1 &&
  fail_test 'unreviewed version was accepted'

[[ "$(locked_release_version o/tool "$tmp/releases.json")" == v9.8.7 ]] ||
  fail_test 'locked version was not read from the release lock'
jq '.releases[1].version = "v9.8.8"' "$tmp/releases.json" > "$tmp/half-moved.json"
(locked_release_version o/tool "$tmp/half-moved.json") >/dev/null 2>&1 &&
  fail_test 'a lock whose platforms disagree on the version was accepted'
(locked_release_version o/missing "$tmp/releases.json") >/dev/null 2>&1 &&
  fail_test 'an unlocked repository reported a version'
[[ "$(bash "$here/install-github-release.sh" --version-of anomalyco/opencode)" == \
  "$(locked_release_version anomalyco/opencode)" ]] ||
  fail_test '--version-of does not print the locked version'

# Every tool the image and setup-repo-checks install has exactly one reviewed
# lock per platform at its version.
# shellcheck source=repo-checks.env
source "$here/repo-checks.env"
for arch in amd64 arm64; do
  for pin in "anomalyco/opencode $(locked_release_version anomalyco/opencode)" \
    "google-antigravity/antigravity-cli $(locked_release_version google-antigravity/antigravity-cli)" \
    "aaif-goose/goose $(locked_release_version aaif-goose/goose)" \
    "twpayne/chezmoi $(locked_release_version twpayne/chezmoi)" \
    "gitleaks/gitleaks $GITLEAKS_VERSION" \
    "koalaman/shellcheck $SHELLCHECK_VERSION"; do
    read -r repository version <<<"$pin"
    select_release "$repository" "$version" "$arch" >/dev/null ||
      fail_test "no reviewed $repository $version lock for $arch"
  done
done

[[ "$RELEASE_MAX_ARCHIVE_BYTES" -eq 134217728 ]] ||
  fail_test 'archive size cap is no longer the reviewed 128 MiB bound'
grep -Fq -- '--max-filesize "$RELEASE_MAX_ARCHIVE_BYTES"' "$here/install-github-release.sh" ||
  fail_test 'curl invocation is missing the reviewed archive size cap'
grep -Fq -- '--retry-max-time "$RELEASE_RETRY_MAX_SECONDS"' "$here/install-github-release.sh" ||
  fail_test 'curl invocation is missing the aggregate retry bound'
grep -Fq -- 'timeout -k 30s "${RELEASE_DOWNLOAD_BUDGET_SECONDS}s"' "$here/install-github-release.sh" ||
  fail_test 'curl invocation is missing the outer install budget'

mkdir -p "$tmp/valid/dir" "$tmp/symlink" "$tmp/dup"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$tmp/valid/dir/tool"
printf 'license\n' > "$tmp/valid/LICENSE"
tar -C "$tmp/valid" -czf "$tmp/valid.tar.gz" LICENSE dir/tool
valid_digest="$(sha256sum "$tmp/valid.tar.gz" | awk '{print $1}')"
validate_release_archive "$tmp/valid.tar.gz" "$valid_digest" dir/tool

(validate_release_archive "$tmp/valid.tar.gz" "$(printf '0%.0s' {1..64})" dir/tool) >/dev/null 2>&1 &&
  fail_test 'digest mismatch was accepted'
(validate_release_archive "$tmp/valid.tar.gz" "$valid_digest" other/tool) >/dev/null 2>&1 &&
  fail_test 'archive without the member was accepted'
(validate_release_archive "$tmp/valid.tar.gz" "$valid_digest" ../tool) >/dev/null 2>&1 &&
  fail_test 'parent-relative member was accepted'

ln -s /etc/passwd "$tmp/symlink/tool"
tar -C "$tmp/symlink" -czf "$tmp/symlink.tar.gz" tool
symlink_digest="$(sha256sum "$tmp/symlink.tar.gz" | awk '{print $1}')"
(validate_release_archive "$tmp/symlink.tar.gz" "$symlink_digest" tool) >/dev/null 2>&1 &&
  fail_test 'archive with a symlinked member was accepted'

# A second entry with the member's name would be extracted over the first.
printf 'one\n' > "$tmp/dup/tool"
tar -C "$tmp/dup" -cf "$tmp/dup.tar" tool
tar -C "$tmp/dup" -rf "$tmp/dup.tar" tool
dup_digest="$(sha256sum "$tmp/dup.tar" | awk '{print $1}')"
(validate_release_archive "$tmp/dup.tar" "$dup_digest" tool) >/dev/null 2>&1 &&
  fail_test 'archive with a duplicated member was accepted'

echo 'install-github-release.test.sh: all cases passed'
