#!/usr/bin/env bash
# Guard invoked by direct-runner.sh's renewable $CREDENTIAL_BIN/gh wrapper
# before delegating to the real gh binary.
#
# 1. Refuses unexpanded '@file' arguments passed to literal-text flags (-b,
#    --body, --notes, -m, --message, and gh api -f/--raw-field), naming the
#    file-reading flag (--body-file, --notes-file, or -F) instead.
# 2. Refuses adding status:needs-human (via gh issue/pr create or edit, or
#    gh api POST/PUT repos/<owner>/<repo>/issues/<number>/labels) unless the
#    created body or an existing comment on that issue or pull request starts
#    with a valid 'Human ask: <1-400 characters>' header line.
set -euo pipefail

: "${REAL_GH_BIN:?REAL_GH_BIN is required}"

# shellcheck disable=SC2016
HAS_HUMAN_ASK_JQ='
  def has_human_ask:
    ((. // "")
      | split("\n")
      | map(sub("\r$"; ""))
      | map(select((test("^[ \t]*$") or test("^[ \t]*<!--.*-->[ \t]*$")) | not))
      | first // "") as $first
    | ($first | capture("^[ \t]*[Hh]uman ask:[ \t]+(?<ask>.{1,400})$") // null) as $m
    | ($m != null)
      and (($m.ask | sub("^[ \t]+"; "") | sub("[ \t]+$"; "")) as $trimmed
        | ($trimmed | length) > 0
          and ($trimmed | test("^@(/|\\./|\\.\\./|~/)\\S*$") | not));
'

is_unexpanded_at_file() {
  local val="$1" allow_stdin="${2:-0}"
  if [ "$allow_stdin" = 1 ] && [ "$val" = "@-" ]; then
    return 0
  fi
  case "$val" in
    *[[:space:]]* | '') return 1 ;;
    @/* | @./* | @../* | @~/*) return 0 ;;
    @*.*)
      local candidate="${val#@}"
      if [[ "$candidate" =~ ^[A-Za-z0-9._-]+$ ]] && [ -f "$candidate" ]; then
        return 0
      fi
      return 1
      ;;
    *) return 1 ;;
  esac
}

csv_has_needs_human() {
  case ",$1," in
    *,status:needs-human,*) return 0 ;;
    *) return 1 ;;
  esac
}

check_literal_flag_value() {
  local flag="$1" val="$2"
  if is_unexpanded_at_file "$val" 0; then
    local file_flag="--body-file"
    case "$flag" in
      --notes | --notes=*) file_flag="--notes-file" ;;
    esac
    echo "gh: refusing literal '@file' value '${val}' on ${flag} (which posts the path string literally instead of reading the file). Pass '${file_flag} ${val#@}' instead." >&2
    exit 2
  fi
}

check_raw_field_kv() {
  local kv="$1"
  case "$kv" in
    *=*)
      local key="${kv%%=*}"
      local val="${kv#*=}"
      if is_unexpanded_at_file "$val" 1; then
        echo "gh: refusing literal '@file' value in '${kv}' on -f/--raw-field (which sends the path string literally instead of reading the file). Pass '-F ${key}=${val}' instead." >&2
        exit 2
      fi
      ;;
  esac
}

issue_has_human_ask_comment() {
  local repo="$1" num="$2" pages
  if ! pages=$(GH_TOKEN="${GH_TOKEN:-}" "$REAL_GH_BIN" api "repos/${repo}/issues/${num}/comments?per_page=100" --paginate --slurp 2>&1); then
    echo "gh: could not verify 'Human ask:' comments on ${repo}#${num} before adding status:needs-human: ${pages}" >&2
    exit 2
  fi
  jq -e "${HAS_HUMAN_ASK_JQ} [.[][] | (.body | has_human_ask)] | any" <<<"$pages" >/dev/null 2>&1
}

# Identify top-level subcommand (`api`, `pr`, `issue`, `release`, ...), skipping
# global flags that take an argument (`-R`, `--repo`, `--hostname`).
subcmd=''
subaction=''
explicit_repo=''
prev=''
for arg in "$@"; do
  if [ -n "$prev" ]; then
    case "$prev" in
      -R | --repo) explicit_repo="$arg" ;;
    esac
    prev=''
    continue
  fi
  case "$arg" in
    -R | --repo | --hostname)
      prev="$arg"
      continue
      ;;
    --repo=*)
      explicit_repo="${arg#--repo=}"
      continue
      ;;
    -*)
      continue
      ;;
  esac
  if [ -z "$subcmd" ]; then
    subcmd="$arg"
  elif [ -z "$subaction" ]; then
    subaction="$arg"
  fi
done

# Pass 1: Reject unexpanded @file values on literal-text flags across all gh calls.
prev=''
for arg in "$@"; do
  if [ -n "$prev" ]; then
    case "$prev" in
      -b | --body | --notes | -m | --message)
        check_literal_flag_value "$prev" "$arg"
        ;;
      -f | --raw-field)
        if [ "$subcmd" = api ]; then
          check_raw_field_kv "$arg"
        fi
        ;;
    esac
    prev=''
    continue
  fi
  case "$arg" in
    -b | --body | --notes | -m | --message)
      prev="$arg"
      ;;
    --body=* | --notes=* | --message=*)
      check_literal_flag_value "${arg%%=*}" "${arg#*=}"
      ;;
    -f | --raw-field)
      if [ "$subcmd" = api ]; then
        prev="$arg"
      fi
      ;;
    --raw-field=*)
      if [ "$subcmd" = api ]; then
        check_raw_field_kv "${arg#--raw-field=}"
      fi
      ;;
    -f*=*)
      if [ "$subcmd" = api ]; then
        check_raw_field_kv "${arg#-f}"
      fi
      ;;
  esac
done

default_repo="${explicit_repo:-${GH_REPO:-${TARGET_REPO:-${REPOSITORY:-}}}}"

# Pass 2: Enforce Human ask: before adding status:needs-human.
if { [ "$subcmd" = pr ] || [ "$subcmd" = issue ]; } && [ "$subaction" = edit ]; then
  adds_needs_human=0
  target_num=''
  url_repo=''
  seen_subaction=0
  prev=''
  for arg in "$@"; do
    if [ -n "$prev" ]; then
      case "$prev" in
        --add-label)
          if csv_has_needs_human "$arg"; then adds_needs_human=1; fi
          ;;
      esac
      prev=''
      continue
    fi
    case "$arg" in
      --add-label) prev="$arg" ;;
      --add-label=*)
        if csv_has_needs_human "${arg#--add-label=}"; then adds_needs_human=1; fi
        ;;
      -R | --repo | --hostname | -t | --title | -b | --body | -F | --body-file | --remove-label | --add-assignee | --remove-assignee | --add-reviewer | --remove-reviewer | --add-project | --remove-project | -m | --milestone | -B | --base)
        prev="$arg"
        ;;
      -*) ;;
      *)
        if [ "$seen_subaction" -lt 2 ]; then
          seen_subaction=$((seen_subaction + 1))
        elif [ -z "$target_num" ]; then
          if [[ "$arg" =~ ^https://github\.com/([^/]+/[^/]+)/(issues|pull)/([0-9]+) ]]; then
            url_repo="${BASH_REMATCH[1]}"
            target_num="${BASH_REMATCH[3]}"
          elif [[ "$arg" =~ ^#?([0-9]+)$ ]]; then
            target_num="${BASH_REMATCH[1]}"
          fi
        fi
        ;;
    esac
  done
  if [ "$adds_needs_human" = 1 ]; then
    resolved_repo="${explicit_repo:-${url_repo:-$default_repo}}"
    if [ -z "$target_num" ] && [ "$subcmd" = pr ]; then
      target_num=$(GH_TOKEN="${GH_TOKEN:-}" "$REAL_GH_BIN" pr view ${resolved_repo:+--repo "$resolved_repo"} --json number --jq .number 2>/dev/null || true)
    fi
    if [ -z "$resolved_repo" ] || [ -z "$target_num" ]; then
      echo "gh: refusing to add status:needs-human without an explicit repository and issue/PR number carrying a 'Human ask:' comment." >&2
      exit 2
    fi
    if ! issue_has_human_ask_comment "$resolved_repo" "$target_num"; then
      echo "gh: refusing to add status:needs-human to ${resolved_repo}#${target_num} without a comment starting with 'Human ask: <1-400 characters>'. Post the park comment first (with --body-file), then add status:needs-human." >&2
      exit 2
    fi
  fi
elif { [ "$subcmd" = pr ] || [ "$subcmd" = issue ]; } && [ "$subaction" = create ]; then
  adds_needs_human=0
  has_body=0
  body_text=''
  body_file=''
  prev=''
  for arg in "$@"; do
    if [ -n "$prev" ]; then
      case "$prev" in
        -l | --label)
          if csv_has_needs_human "$arg"; then adds_needs_human=1; fi
          ;;
        -b | --body)
          has_body=1
          body_text="$arg"
          ;;
        -F | --body-file)
          has_body=1
          body_file="$arg"
          ;;
      esac
      prev=''
      continue
    fi
    case "$arg" in
      -l | --label | -b | --body | -F | --body-file) prev="$arg" ;;
      --label=*)
        if csv_has_needs_human "${arg#--label=}"; then adds_needs_human=1; fi
        ;;
      --body=*)
        has_body=1
        body_text="${arg#--body=}"
        ;;
      --body-file=*)
        has_body=1
        body_file="${arg#--body-file=}"
        ;;
    esac
  done
  if [ "$adds_needs_human" = 1 ]; then
    if [ -n "$body_file" ] && [ "$body_file" != "-" ]; then
      if [ ! -f "$body_file" ]; then
        echo "gh: body file '$body_file' does not exist." >&2
        exit 2
      fi
      body_text="$(cat "$body_file")"
    fi
    if [ "$has_body" != 1 ] || { [ "$body_file" != "-" ] && ! jq -e -Rs "${HAS_HUMAN_ASK_JQ} has_human_ask" <<<"$body_text" >/dev/null 2>&1; }; then
      echo "gh: refusing to create an issue or pull request with status:needs-human unless its body starts with 'Human ask: <1-400 characters>'." >&2
      exit 2
    fi
  fi
elif [ "$subcmd" = api ]; then
  api_method=''
  api_endpoint=''
  api_has_payload=0
  api_mentions_needs_human=0
  api_input_file=''
  seen_api=0
  prev=''
  for arg in "$@"; do
    if [ -n "$prev" ]; then
      case "$prev" in
        -X | --method) api_method="${arg^^}" ;;
        -f | --raw-field | -F | --field)
          api_has_payload=1
          case "$arg" in *status:needs-human*) api_mentions_needs_human=1 ;; esac
          ;;
        --input)
          api_has_payload=1
          api_input_file="$arg"
          ;;
      esac
      prev=''
      continue
    fi
    case "$arg" in
      -X | --method | -f | --raw-field | -F | --field | --input | -H | --header | -q | --jq | -t | --template | --cache | --hostname)
        prev="$arg"
        ;;
      --method=*)
        val="${arg#--method=}"
        api_method="${val^^}"
        ;;
      --raw-field=* | --field=* | -f*=* | -F*=*)
        api_has_payload=1
        case "$arg" in *status:needs-human*) api_mentions_needs_human=1 ;; esac
        ;;
      --input=*)
        api_has_payload=1
        api_input_file="${arg#--input=}"
        ;;
      -*) ;;
      *)
        if [ "$seen_api" = 0 ] && [ "$arg" = api ]; then
          seen_api=1
        elif [ -z "$api_endpoint" ]; then
          api_endpoint="${arg#/}"
        fi
        ;;
    esac
  done
  if [ -z "$api_method" ]; then
    if [ "$api_has_payload" = 1 ]; then api_method=POST; else api_method=GET; fi
  fi
  if [ -n "$api_input_file" ] && [ "$api_input_file" != "-" ] && [ -f "$api_input_file" ]; then
    if grep -Fq 'status:needs-human' "$api_input_file"; then
      api_mentions_needs_human=1
    fi
  fi
  if { [ "$api_method" = POST ] || [ "$api_method" = PUT ]; } &&
    [ "$api_mentions_needs_human" = 1 ] &&
    [[ "$api_endpoint" =~ ^repos/([^/]+/[^/]+)/issues/([0-9]+)/labels/?$ ]]; then
    api_repo="${BASH_REMATCH[1]}"
    api_num="${BASH_REMATCH[2]}"
    if ! issue_has_human_ask_comment "$api_repo" "$api_num"; then
      echo "gh: refusing to add status:needs-human to ${api_repo}#${api_num} without a comment starting with 'Human ask: <1-400 characters>'. Post the park comment first (with --body-file), then add status:needs-human." >&2
      exit 2
    fi
  fi
fi
