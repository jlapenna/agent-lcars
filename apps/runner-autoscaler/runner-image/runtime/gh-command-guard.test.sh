#!/usr/bin/env bash
# Unit tests for runtime/gh-command-guard.sh: refuses unexpanded @file paths on
# literal-text gh flags and refuses adding status:needs-human without a readable
# 'Human ask:' on the target issue or pull request.
set -euo pipefail

runtime_dir=$(cd "$(dirname "$0")" && pwd)
guard="$runtime_dir/gh-command-guard.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

printf 'Human ask: Real file contents\n' > "$tmp/park-comment.md"
printf '{"labels":["status:needs-human"]}\n' > "$tmp/labels-needs-human.json"
printf '{"labels":["type:bug"]}\n' > "$tmp/labels-bug.json"

fake_gh="$tmp/real-gh"
cat > "$fake_gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'CALL %s\n' "$*" >> "$FAKE_GH_LOG"
if [[ "$*" == *"issues/"*"/comments"* ]]; then
  cat "$FAKE_COMMENTS_JSON"
  exit 0
fi
exit 0
EOF
chmod +x "$fake_gh"

export FAKE_GH_LOG="$tmp/gh.log"
export FAKE_COMMENTS_JSON="$tmp/comments.json"
echo '[[]]' > "$FAKE_COMMENTS_JSON"

run_guard() {
  : > "$FAKE_GH_LOG"
  (
    cd "$tmp"
    REAL_GH_BIN="$fake_gh" TARGET_REPO="octo/example" GH_TOKEN="fake-token" \
      bash "$guard" "$@"
  ) >"$tmp/out" 2>"$tmp/err"
}

expect_reject() {
  local expected="$1"
  shift
  if run_guard "$@"; then
    echo "expected rejection for: gh $* (got success)" >&2
    exit 1
  fi
  grep -Fq -- "$expected" "$tmp/err" || {
    echo "expected '$expected' in stderr for 'gh $*', got: $(cat "$tmp/err")" >&2
    exit 1
  }
}

expect_allow() {
  if ! run_guard "$@"; then
    echo "expected allow for: gh $*, got stderr: $(cat "$tmp/err")" >&2
    exit 1
  fi
}

# 1. Literal @file passed to --body / -b / --notes / -m is rejected.
expect_reject "--body-file /tmp/heal-7799-park-comment.md" \
  pr comment 7799 --body "@/tmp/heal-7799-park-comment.md"
expect_reject "--body-file ./park.md" \
  issue comment 42 -b "@./park.md"
expect_reject "--body-file ../park.md" \
  pr create --title "t" --body="@../park.md"
expect_reject "--body-file ~/park.md" \
  pr review 42 --comment -b "@~/park.md"
expect_reject "--notes-file /tmp/release.md" \
  release create v1.0.0 --notes "@/tmp/release.md"
expect_reject "--body-file park-comment.md" \
  pr comment 7799 --body "@park-comment.md"

# 2. Literal @file passed to gh api -f / --raw-field is rejected.
expect_reject "-F body=@/tmp/heal-7799-park-comment.md" \
  api repos/octo/example/issues/7799/comments -f "body=@/tmp/heal-7799-park-comment.md"
expect_reject "-F body=@./park.md" \
  api repos/octo/example/issues/7799/comments --raw-field "body=@./park.md"
expect_reject "-F body=@-" \
  api repos/octo/example/issues/7799/comments -fbody=@-
expect_reject "-F body=@park-comment.md" \
  api repos/octo/example/issues/7799/comments --raw-field="body=@park-comment.md"

# 3. Legitimate @mentions and ordinary bodies are allowed.
expect_allow pr comment 7799 --body "@jlapenna ready for review"
expect_allow pr comment 7799 --body "@claude"
expect_allow pr comment 7799 --body-file "$tmp/park-comment.md"
expect_allow api repos/octo/example/issues/7799/comments -f "body=@jlapenna thanks"
expect_allow api repos/octo/example/issues/7799/comments -F "body=@$tmp/park-comment.md"

# 4. Adding status:needs-human without a readable 'Human ask:' comment is refused.
echo '[[]]' > "$FAKE_COMMENTS_JSON"
expect_reject "Human ask:" \
  pr edit 7799 --add-label status:needs-human
expect_reject "Human ask:" \
  issue edit 7799 --add-label=type:bug,status:needs-human
expect_reject "Human ask:" \
  api -X POST repos/octo/example/issues/7799/labels -f "labels[]=status:needs-human"
expect_reject "Human ask:" \
  api repos/octo/example/issues/7799/labels --input "$tmp/labels-needs-human.json"

# Even if a broken '@/tmp/...' comment was already posted, status:needs-human is still refused.
jq -cn '[[{id:1,user:{type:"Bot"},body:"@/tmp/heal-7799-park-comment.md"},{id:2,user:{type:"Bot"},body:"Human ask: @/tmp/heal-7799-park-comment.md"}]]' > "$FAKE_COMMENTS_JSON"
expect_reject "Human ask:" \
  pr edit 7799 --add-label status:needs-human

# Creating an issue/PR with status:needs-human requires Human ask: in its body.
expect_reject "Human ask:" \
  issue create --title "Drift" --label status:needs-human --body "No human ask header here."
expect_allow \
  issue create --title "Drift" --label status:needs-human --body-file "$tmp/park-comment.md"

# 5. Once a comment on the issue/PR carries a valid Human ask:, status:needs-human is allowed.
jq -cn '[[{id:3,user:{type:"Bot"},body:"Human ask: Approve the production cutover.\n\nDetails."}]]' > "$FAKE_COMMENTS_JSON"
expect_allow pr edit 7799 --add-label status:needs-human
expect_allow pr edit https://github.com/octo/example/pull/7799 --add-label status:needs-human
expect_allow api -X POST repos/octo/example/issues/7799/labels -f "labels[]=status:needs-human"

# 6. Removing status:needs-human or adding other labels needs no comment lookup.
echo '[[]]' > "$FAKE_COMMENTS_JSON"
expect_allow pr edit 7799 --remove-label status:needs-human
expect_allow api -X DELETE repos/octo/example/issues/7799/labels/status:needs-human
expect_allow pr edit 7799 --add-label status:blocked
expect_allow api repos/octo/example/issues/7799/labels --input "$tmp/labels-bug.json"
! grep -Fq '/comments' "$FAKE_GH_LOG" || {
  echo "non-needs-human call unexpectedly queried comments" >&2
  exit 1
}

echo "gh-command-guard scenarios: OK"
