#!/usr/bin/env bash
# Install one executable from a reviewed GitHub release archive.
#
#   TARGETARCH=amd64 install-github-release.sh REPOSITORY VERSION BINARY DEST_DIR
#   install-github-release.sh --version-of REPOSITORY
#
# runtime-releases.json is the only source of release pins: one entry per
# repository, version and architecture names the asset, its SHA-256 and the
# archive member to install. A tool's version is read from it
# (`--version-of`), never kept in a second file. Renovate's github-release-attachments manager
# moves each version and digest together. `{version}` in an asset or member
# name stands for the version without its leading `v`.
#
# This runs as root during image construction and in the published
# setup-repo-checks action. Never accept a mutable installer, an unpinned
# release or an archive-controlled path.
set -euo pipefail

readonly RELEASE_MAX_ARCHIVE_BYTES=134217728
readonly RELEASE_DOWNLOAD_BUDGET_SECONDS=600
readonly RELEASE_RETRY_MAX_SECONDS=570
release_temp_dir=''

release_fail() {
  echo "Release install failed: $*" >&2
  exit 1
}

# Prints "<tag>\t<asset>\t<sha256>\t<member>" for exactly one reviewed entry.
select_release() {
  local repository="$1" version="$2" arch="$3"
  local manifest="${4:-${RUNTIME_RELEASES:-$(dirname "${BASH_SOURCE[0]}")/runtime-releases.json}}"
  jq -er --arg repository "$repository" --arg version "${version#v}" --arg arch "$arch" '
    [.releases[] | select(.repository == $repository
      and (.version | ltrimstr("v")) == $version and .architecture == $arch)]
    | if length == 1 then .[0] else error("expected one platform release") end
    | select((.sha256 | test("^[a-f0-9]{64}$")) and (.member | type == "string"))
    | ($version) as $plain
    | [.version, (.asset | gsub("[{]version[}]"; $plain)),
       .sha256, (.member | gsub("[{]version[}]"; $plain))]
    | @tsv
  ' "$manifest" || release_fail "no reviewed $repository artifact for $version/$arch"
}

# Prints the one version runtime-releases.json locks for REPOSITORY. Every
# platform entry must name it, so a half-moved lock fails here.
locked_release_version() {
  local repository="$1"
  local manifest="${2:-${RUNTIME_RELEASES:-$(dirname "${BASH_SOURCE[0]}")/runtime-releases.json}}"
  jq -er --arg repository "$repository" '
    [.releases[] | select(.repository == $repository) | .version] | unique
    | if length == 1 then .[0] else error("expected one locked version") end
  ' "$manifest" || release_fail "no single locked version for $repository"
}

# The member must be one regular file: no symlink, hard link, directory or
# duplicate entry that tar would extract over it.
validate_release_archive() {
  local archive="$1" digest="$2" member="$3"
  printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status ||
    release_fail 'SHA-256 does not match the reviewed release artifact'
  [[ "$member" != /* && "/$member/" != */../* ]] ||
    release_fail "unsafe archive member path: $member"
  [[ "$(LC_ALL=C tar -tvf "$archive" -- "$member" 2>/dev/null | cut -c1)" == '-' ]] ||
    release_fail "archive member $member must be exactly one regular file"
}

install_release() {
  local repository="$1" version="$2" binary="$3" dest="$4"
  local tag asset digest member archive
  [[ "$binary" =~ ^[A-Za-z0-9._-]+$ ]] || release_fail "invalid binary name: $binary"
  IFS=$'\t' read -r tag asset digest member < <(
    select_release "$repository" "$version" "${TARGETARCH:?TARGETARCH is required}"
  ) || release_fail "cannot select reviewed release for $repository $version"
  release_temp_dir="$(mktemp -d)"
  trap 'rm -rf -- "$release_temp_dir"' EXIT
  archive="$release_temp_dir/$asset"
  timeout -k 30s "${RELEASE_DOWNLOAD_BUDGET_SECONDS}s" \
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      --retry 3 --retry-max-time "$RELEASE_RETRY_MAX_SECONDS" \
      --connect-timeout 30 --max-time "$RELEASE_RETRY_MAX_SECONDS" \
      --max-filesize "$RELEASE_MAX_ARCHIVE_BYTES" \
      "https://github.com/$repository/releases/download/$tag/$asset" \
      --output "$archive"
  validate_release_archive "$archive" "$digest" "$member"
  mkdir "$release_temp_dir/x"
  tar -xf "$archive" --no-same-owner --no-same-permissions \
    -C "$release_temp_dir/x" -- "$member"
  install -d "$dest"
  install -m 0755 "$release_temp_dir/x/$member" "$dest/$binary"
  rm -rf -- "$release_temp_dir"
  trap - EXIT
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  if [[ $# -eq 2 && "$1" == --version-of ]]; then
    locked_release_version "$2"
  else
    [[ $# -eq 4 ]] || release_fail 'usage: install-github-release.sh REPOSITORY VERSION BINARY DEST_DIR | --version-of REPOSITORY'
    install_release "$@"
  fi
fi
