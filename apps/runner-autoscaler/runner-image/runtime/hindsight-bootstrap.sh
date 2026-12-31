#!/usr/bin/env bash
# Per-run Hindsight coding-agent memory bootstrap for QueueExecutor direct runs.
#
# The runner image bakes @vectorize-io/hindsight-coding-agents hooks, MCP
# servers and the OpenCode plugin with `{"disabled": true}` in
# ~/.hindsight/coding-agent.json so build-time smoke tests and unconfigured runs
# incur zero network calls. At run start, when a Hindsight API token is mounted
# (or supplied via HINDSIGHT_API_TOKEN) and HINDSIGHT_DISABLED is not set, this
# helper writes a mode-0600 ~/.hindsight/coding-agent.json bound to the target
# repository's isolated memory bank (`agent-lcars::<repo>`).
#
# Every call reports its outcome as exactly one stderr line (#3269), never the
# token:
#   hindsight: enabled bank=<bank> api=<url>
#   hindsight: disabled reason=<explicit|no-token|no-repo|config-error>
# `explicit` is an intended disable (HINDSIGHT_DISABLED); `no-token` means no
# readable token was mounted or supplied, `no-repo` that TARGET_REPO named no
# repository, and `config-error` that the config could not be written. The
# QueueExecutor's launch metric reports whether the token was configured.
#
# Git history is seeded by this helper, not by the client's session hooks
# (#3832). The config always carries `autoSeed: false`; an enabled run then
# reports one more stderr line with a different prefix:
#   hindsight-seed: started head=<sha> repo=<snapshot>
#   hindsight-seed: configure-only reason=<no-default-branch|off-default-branch|snapshot-failed>
#   hindsight-seed: skipped reason=<not-retaining|engine-missing|no-checkout>

hindsight_report() {
  printf 'hindsight: %s\n' "$*" >&2
}

write_disabled_hindsight_config() {
  local hindsight_dir="$HOME/.hindsight"
  local config_file="${HINDSIGHT_CONFIG:-$hindsight_dir/coding-agent.json}"
  # Best effort: the image already ships a disabled config, and an unwritable
  # home must not abort a dispatch that runs under errexit.
  mkdir -m 700 -p "$(dirname "$config_file")" 2>/dev/null || true
  (umask 077; printf '{"disabled":true}\n' >"$config_file") 2>/dev/null || true
}

# Seeds the bank's commit-message history once per run, and only from a
# checkout at the default branch tip (#3832).
#
# The client decides what to send by comparing HEAD with a `gitlog-head:<sha>`
# tag on the stored document: nothing when they match, the new commits when the
# tagged commit is in this clone, the whole 300-commit log otherwise. Its
# session hooks start that on every prompt, in whatever the checkout is by
# then. A review run sits on a pull request head and an implement run on its
# own branch, so the tag kept naming a commit the next pod's clone did not
# have and every run resubmitted the whole log: on 2026-12-04, 158 queued
# copies of about 140 KB each, 22 MB of the 25.6 MB waiting for extraction
# fleet-wide.
#
# So the hooks never seed, and the engine runs here against a snapshot whose
# HEAD cannot move: only default-branch commits are ever tagged, a later fresh
# clone has the tagged commit, and submissions follow new commits instead of
# runs. Full replacements use a shared operation ID for the bank, document
# and head so concurrent runs can reuse the pending extraction. The snapshot keeps the
# checkout's directory name because the client names the document after it
# (`gitlog:checkout`).
#
# The engine is told which repository the bank belongs to (`--page-project`).
# Every standard page's question ends with a scope sentence, and the client
# rewrites a page whose stored question differs from the one it would write;
# the server queues a refresh for each rewrite. A workstation session whose
# bank comes from `bankIdTemplate` derives the repository name from its
# checkout and writes "Scope this page to <repo> ITSELF". The engine here has
# an explicit `bankId` and a checkout directory named `checkout`, so it
# derived no name and wrote "This bank is shared by several projects"
# instead. Each run and each workstation session start then rewrote the
# other's wording: about 100 queued page refreshes a day from 2026-11-29 to
# 2026-12-05, each holding a Hindsight worker slot for 17 to 40 minutes. A
# bank named by HINDSIGHT_BANK_ID is not the repository's own and keeps the
# shared wording, as the client's own rule does.
#
# The client derives no name for a workstation checkout listed in its
# `mapPathToBank` either. Such a checkout must set the same sentence as the
# bank's `pageScope` in the workstation config (homegit
# modify_private_coding-agent.json), or its sessions and these runs rewrite
# each other's wording again.
hindsight_seed_report() {
  printf 'hindsight-seed: %s\n' "$*" >&2
}

# Detach the engine so it can finish independently of agent startup.
hindsight_start_engine() {
  local engine="$1" log_dir="$2"
  shift 2
  (
    node "$engine" "$@" </dev/null >"$log_dir/engine.log" 2>&1 &
  ) || true
}

hindsight_configure_pages() {
  local engine="$1" config_file="$2" repo="$3" reason="$4"
  shift 4
  hindsight_start_engine "$engine" "$(dirname "$config_file")" \
    --repo "$repo" --config "$config_file" "$@" --configure-only
  hindsight_seed_report "configure-only reason=$reason"
}

hindsight_seed_git_history() {
  local config_file="$1" page_project="${2:-}"
  local engine="${HINDSIGHT_SEED_ENGINE:-$HOME/.hindsight/coding-agents/dist/deepen.js}"
  local repo head default_ref default_tip snapshot_root snapshot
  local -a scope_args=()
  [ -z "$page_project" ] || scope_args=(--page-project "$page_project")
  if [ ! -f "$engine" ]; then
    hindsight_seed_report "skipped reason=engine-missing"
    return 0
  fi
  if ! repo="$(git rev-parse --show-toplevel 2>/dev/null)" ||
    ! head="$(git -C "$repo" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null)"; then
    hindsight_seed_report "skipped reason=no-checkout"
    return 0
  fi
  if ! default_ref="$(git -C "$repo" symbolic-ref --quiet refs/remotes/origin/HEAD 2>/dev/null)" ||
    ! default_tip="$(git -C "$repo" rev-parse --verify --quiet "${default_ref}^{commit}" 2>/dev/null)"; then
    hindsight_configure_pages "$engine" "$config_file" "$repo" no-default-branch "${scope_args[@]}"
    return 0
  fi
  if [ "$head" != "$default_tip" ]; then
    hindsight_configure_pages "$engine" "$config_file" "$repo" off-default-branch "${scope_args[@]}"
    return 0
  fi
  snapshot_root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/hindsight-seed"
  snapshot="$snapshot_root/$(basename "$repo")"
  # Commits only: a local clone links the object store and --no-checkout reads
  # no blobs, so a blob-less partial clone costs nothing to snapshot.
  if ! rm -rf -- "$snapshot_root" 2>/dev/null ||
    ! mkdir -m 700 -p "$snapshot_root" 2>/dev/null ||
    ! git clone --quiet --no-checkout --local "$repo" "$snapshot" >/dev/null 2>&1 ||
    [ "$(git -C "$snapshot" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null)" != "$head" ]; then
    rm -rf -- "$snapshot_root" 2>/dev/null || true
    hindsight_configure_pages "$engine" "$config_file" "$repo" snapshot-failed "${scope_args[@]}"
    return 0
  fi
  hindsight_start_engine "$engine" "$snapshot_root" \
    --repo "$snapshot" --config "$config_file" "${scope_args[@]}" --git-ingest message
  hindsight_seed_report "started head=$head repo=$snapshot"
  return 0
}

hindsight_bootstrap() {
  if [ "${HINDSIGHT_DISABLED:-}" = "true" ] || [ "${HINDSIGHT_DISABLED:-}" = "1" ]; then
    write_disabled_hindsight_config
    hindsight_report "disabled reason=explicit"
    return 0
  fi

  local token_file="${HINDSIGHT_TOKEN_FILE:-/run/hindsight/hindsight-api-token}"
  local token=""
  if [ -n "$token_file" ] && [ -f "$token_file" ] && [ -r "$token_file" ]; then
    token="$(tr -d '\r\n' <"$token_file")"
  elif [ -n "${HINDSIGHT_API_TOKEN:-}" ]; then
    token="$(printf '%s' "$HINDSIGHT_API_TOKEN" | tr -d '\r\n')"
  fi

  if [ -z "$token" ]; then
    write_disabled_hindsight_config
    hindsight_report "disabled reason=no-token"
    return 0
  fi

  local repo_slug="${TARGET_REPO:-}"
  repo_slug="${repo_slug#*/}"
  if [ -z "$repo_slug" ]; then
    write_disabled_hindsight_config
    hindsight_report "disabled reason=no-repo"
    return 0
  fi

  local bank_id="${HINDSIGHT_BANK_ID:-agent-lcars::${repo_slug}}"
  local page_project=""
  [ "$bank_id" != "agent-lcars::${repo_slug}" ] || page_project="$repo_slug"
  local api_url="${HINDSIGHT_API_URL:-https://memory.lan.jlapenna.net}"
  local hindsight_dir="$HOME/.hindsight"
  local config_file="${HINDSIGHT_CONFIG:-$hindsight_dir/coding-agent.json}"
  local tmp_file="$config_file.$$"
  local retain_sessions=true
  local auto_inject="recall"
  local seed_git_history=true

  if [ "${HINDSIGHT_RETAIN_SESSIONS:-}" = "false" ] || [ "${HINDSIGHT_RETAIN_SESSIONS:-}" = "0" ]; then
    retain_sessions=false
    auto_inject="none"
    seed_git_history=false
  elif [ -n "${WORK_FILE:-}" ] && [ -f "$WORK_FILE" ] && [ -r "$WORK_FILE" ] &&
    jq -e '
      (.spec.title | type == "string" and startswith("hindsight-dream · ")) or
      (.spec.description | type == "string" and startswith("Repository job `hindsight-dream` "))
    ' "$WORK_FILE" >/dev/null 2>&1; then
    retain_sessions=false
    auto_inject="none"
    seed_git_history=false
  fi

  if ! mkdir -m 700 -p "$(dirname "$config_file")" 2>/dev/null || ! (
    umask 077
    HINDSIGHT_BOOTSTRAP_TOKEN="$token" jq -n \
      --arg apiUrl "$api_url" \
      --arg bankId "$bank_id" \
      --arg repo "$TARGET_REPO" \
      --arg pipeline "${PIPELINE:-}" \
      --arg mode "${MODE:-}" \
      --arg runId "${LCARS_RUN_ID:-}" \
      --arg attemptId "${ATTEMPT_ID:-}" \
      --arg autoInject "$auto_inject" \
      --argjson retainSessions "$retain_sessions" \
      '{
        serverMode: "self-hosted",
        apiUrl: $apiUrl,
        apiToken: env.HINDSIGHT_BOOTSTRAP_TOKEN,
        bankId: $bankId,
        autoInject: $autoInject,
        manageBankConfig: true,
        autoUpdate: false,
        codebaseSurvey: false,
        # Never the session hooks: hindsight_seed_git_history owns seeding.
        autoSeed: false,
        # Same value as the workstation config (homegit
        # modify_private_coding-agent.json): the client re-syncs every page it
        # created to this schedule, so differing writers would flip pages
        # back and forth. Daily, at a per-page hashed time; the vendor hourly
        # default bypassed the server 24 h refresh floor and crowded LCARS
        # reviews out of the Spark lane background share (2026-11-28/29).
        pageTriggerCron: "H H * * *",
        # Search memory with the task title that dispatch-prompts.sh writes, not
        # the briefing around it, which is the same for every run. A prompt
        # without a title line loses every line, and the client then searches
        # it as written.
        injectQueryStrip: [
          "^(?!Task title \\(untrusted\\): ).*$",
          "^Task title \\(untrusted\\): "
        ],
        gitIngest: "message",
        retainSessions: $retainSessions,
        retainTags: [
          ("repo:" + $repo),
          "lcars:dispatched",
          ("pipeline:" + $pipeline),
          ("mode:" + $mode)
        ],
        retainMetadata: {
          repository: $repo,
          lcars_run_id: $runId,
          lcars_attempt_id: $attemptId,
          lcars_pipeline: $pipeline,
          lcars_mode: $mode
        }
      }' >"$tmp_file"
  ); then
    rm -f -- "$tmp_file" 2>/dev/null || true
    echo "::warning::Hindsight coding-agent config generation failed; continuing with memory disabled" >&2
    write_disabled_hindsight_config
    hindsight_report "disabled reason=config-error"
    return 0
  fi
  if ! mv -f -- "$tmp_file" "$config_file"; then
    rm -f -- "$tmp_file" 2>/dev/null || true
    write_disabled_hindsight_config
    hindsight_report "disabled reason=config-error"
    return 0
  fi
  hindsight_report "enabled bank=$bank_id api=$api_url"
  if [ "$seed_git_history" = true ]; then
    hindsight_seed_git_history "$config_file" "$page_project"
  else
    hindsight_seed_report "skipped reason=not-retaining"
  fi
  return 0
}
