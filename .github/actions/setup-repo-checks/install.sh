#!/usr/bin/env bash
# Native tools keep the fleet's ephemeral workers socketless. Install only in
# RUNNER_TEMP, never into the checkout or the host's system toolchain.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The action download includes the repository's shared image-owned pins.
# shellcheck source=../../../apps/runner-autoscaler/runner-image/repo-checks.env
source "$here/../../../apps/runner-autoscaler/runner-image/repo-checks.env"
case "${TOOL_SOURCE-install}" in
  baked|install) ;;
  *) echo 'tool-source must be baked or install.' >&2; exit 1 ;;
esac

[[ "$(uname -s)" == Linux ]] || { echo 'Only Linux runners are supported.' >&2; exit 1; }
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo 'Unsupported runner architecture.' >&2; exit 1 ;;
esac
case "${CHECK_TOOL:?}" in
  gitleaks|actionlint) ;;
  *) echo 'tool must be gitleaks or actionlint.' >&2; exit 1 ;;
esac
# An empty actionlint-version selects the pinned default: the image's own
# copy in baked mode, this action's sibling copy in install mode.
[[ -z "${ACTIONLINT_VERSION:-}" || "$ACTIONLINT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
# Baked mode is validation only: never create a package target or fall back.
require_version() {
  local binary="$1" expected="$2" output
  shift 2
  if ! command -v "$binary" >/dev/null 2>&1; then
    echo "baked $binary is missing (expected $expected)." >&2
    exit 1
  fi
  output="$("$binary" "$@")" || { echo "baked $binary failed to report its version." >&2; exit 1; }
  case "$binary" in
    gitleaks) output="$(printf '%s\n' "$output" | head -n 1)" ;;
    actionlint|pyflakes) output="$(printf '%s\n' "$output" | head -n 1 | awk '{print $1}')" ;;
    shellcheck) output="$(printf '%s\n' "$output" | sed -n 's/^version: //p')" ;;
  esac
  [[ "$binary" != actionlint ]] || output="${output#v}"
  [[ "$output" == "$expected" ]] || {
    echo "baked $binary version mismatch: expected $expected, got $output." >&2
    exit 1
  }
}
if [[ "${TOOL_SOURCE-install}" == baked ]]; then
  # Baked tools must match the pins the image was built with. This action is
  # consumed at @main, so its own pins move before Homelab republishes the
  # image; checking against them failed every caller after each pin bump.
  pins="${AGENT_LCARS_REPO_CHECKS_PINS:-/usr/local/share/agent-lcars-tooling/repo-checks.env}"
  [[ -r "$pins" ]] || { echo "baked scanner pins are missing ($pins)." >&2; exit 1; }
  # shellcheck source=../../../apps/runner-autoscaler/runner-image/repo-checks.env
  source "$pins"
  release_helper="${AGENT_LCARS_RELEASE_HELPER:-/usr/local/lib/agent-lcars/install-github-release.sh}"
  baked_release_version() {
    local repo="$1" fallback="$2" ver
    if [[ -n "$fallback" ]]; then
      printf '%s\n' "${fallback#v}"
      return 0
    fi
    ver="$(bash "$release_helper" --version-of "$repo")" || return 1
    printf '%s\n' "${ver#v}"
  }
  if [[ "$CHECK_TOOL" == gitleaks ]]; then
    gitleaks_expected="$(baked_release_version gitleaks/gitleaks "${GITLEAKS_VERSION:-}")"
    require_version gitleaks "$gitleaks_expected" version
  else
    actionlint_pin="${pins%/*}/actionlint-version"
    [[ -n "${ACTIONLINT_VERSION:-}" || -r "$actionlint_pin" ]] ||
      { echo "baked actionlint pin is missing ($actionlint_pin)." >&2; exit 1; }
    require_version actionlint "${ACTIONLINT_VERSION:-$(<"$actionlint_pin")}" -version
    shellcheck_expected="$(baked_release_version koalaman/shellcheck "${SHELLCHECK_VERSION:-}")"
    require_version shellcheck "$shellcheck_expected" --version
    require_version pyflakes "$PYFLAKES_VERSION" --version
  fi
  exit 0
fi

install_dir="$(mktemp -d "${RUNNER_TEMP:?}/repo-checks.XXXXXX")"
mkdir "$install_dir/bin"
cd "$install_dir"

# gitleaks and ShellCheck come from the image's reviewed release locks
# (runtime-releases.json). actionlint accepts a caller-selected version, so
# it is verified against that release's own checksums file instead.
# shellcheck source=../../../apps/runner-autoscaler/runner-image/install-github-release.sh
source "$here/../../../apps/runner-autoscaler/runner-image/install-github-release.sh"
export TARGETARCH="$arch"

if [[ "$CHECK_TOOL" == gitleaks ]]; then
  install_release gitleaks/gitleaks "$(locked_release_version gitleaks/gitleaks)" gitleaks bin
  bin/gitleaks version
else
  version="${ACTIONLINT_VERSION:-$(<"$here/../../../apps/runner-autoscaler/runner-image/actionlint-version")}"
  url="https://github.com/rhysd/actionlint/releases/download/v$version"
  asset="actionlint_${version}_linux_${arch}.tar.gz"
  curl --fail --silent --show-error --location --retry 3 "$url/$asset" -o "$asset"
  curl --fail --silent --show-error --location --retry 3 \
    "$url/actionlint_${version}_checksums.txt" -o checksums.txt
  awk -v asset="$asset" '$2 == asset { print }' checksums.txt > selected.sha256
  [[ "$(wc -l < selected.sha256)" -eq 1 ]]
  sha256sum --check selected.sha256
  tar -xzf "$asset" -C bin actionlint
  install_release koalaman/shellcheck "$(locked_release_version koalaman/shellcheck)" shellcheck bin
  # Keep both embedded-script analyzers from the former actionlint image.
  # --target works with externally-managed Python and needs no sudo/venv.
  python3 -m pip install --disable-pip-version-check --no-compile \
    --target "$install_dir/python" "pyflakes==$PYFLAKES_VERSION"
  printf '#!/usr/bin/env bash\nexport PYTHONPATH=%q\nexec python3 -m pyflakes "$@"\n' \
    "$install_dir/python" > bin/pyflakes
  chmod +x bin/pyflakes
  bin/actionlint -version
  bin/shellcheck --version
  bin/pyflakes --version
fi
printf '%s\n' "$install_dir/bin" >> "${GITHUB_PATH:?}"
