#!/usr/bin/env bash
# Offline contract: the image's real Claude Code, Codex, Antigravity, Pi and
# OpenCode CLIs run the hook telemetry this image installs, and each session
# reaches the local spool as SessionEventV1 events stamped with the dispatched
# run. A CLI release that renames a hook, changes its payload or stops running
# it must fail publication here instead of silently dropping live sessions
# (docs/hooks-telemetry-design.md section 8).
#
# A localhost provider asks each CLI for one tool call, then answers "ok";
# nothing leaves the container. No writer is configured, so the flusher leaves
# the events in the spool. OpenCode's continuation fixture
# finishes this gate with the same real telemetry assertions, using one framework
# run for both compaction/continuation and telemetry instead of two cold starts.
set -euo pipefail

lib_dir="${HOOK_TEST_LIB_DIR:-/usr/local/lib/agent-lcars}"
claude_bin="${CLAUDE_BIN:-$(command -v claude)}"
codex_bin="${CODEX_BIN:-$(command -v codex)}"
agy_bin="${AGY_BIN:-$(command -v agy)}"
pi_bin="${PI_BIN:-$(command -v pi)}"
run_timeout_seconds=60
event_timeout_seconds=30

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

tmp="$(mktemp -d)"
server_pid=""
cleanup() {
  local drain_status=0
  # CLI exit and spooled events do not mean its detached hook clients exited.
  # Drain only this test's unique TMPDIR before deleting files they still use.
  python3 "$(dirname "${BASH_SOURCE[0]}")/drain-hook-test-clients.py" "$tmp" || drain_status=$?
  if [ -n "$server_pid" ]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  if [ "$drain_status" -eq 75 ]; then
    if [ -n "${HOOK_TEST_LIB_DIR:-}" ]; then
      printf 'deadline\n' > "$lib_dir/.hook-smoke-deadline-degraded" || return 1
    fi
    return 0
  fi
  if [ "$drain_status" -ne 0 ]; then
    return 1
  fi
  rm -rf "$tmp" || return 1
  [ ! -e "$tmp" ] || return 1
}
on_exit() {
  local exit_status=$?
  if cleanup; then
    if [ -n "${HOOK_TEST_LIB_DIR:-}" ] && [ ! -e "$lib_dir/.hook-smoke-deadline-degraded" ]; then
      printf "drained\n" > "$lib_dir/.hook-smoke-drained" || exit 1
    fi
  elif [ "$exit_status" -eq 0 ]; then
    exit 1
  fi
  exit "$exit_status"
}
trap on_exit EXIT

# The hook stubs run `lcars` from PATH; point it at this image's bundle.
mkdir -p "$tmp/bin" "$tmp/work"
printf '#!/bin/sh\nunset LCARS_TELEMETRY_CREDENTIALS_FILE\nif [ "${1:-}" = hook ]; then\n  exec node %q "$@"\nfi\nexec node %q "$@"\n' "$lib_dir/lcars-hook.cjs" "$lib_dir/lcars-session-title.cjs" > "$tmp/bin/lcars"
chmod +x "$tmp/bin/lcars"

cat > "$tmp/provider.mjs" <<'JS'
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
const [, , portFile, lifecycleFile, homes, paceHookEvents] = process.argv;
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events) res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
};
const usage = { input_tokens: 1, output_tokens: 1 };
let lifecycleRecords = 0;
const record = (value) => {
  if (lifecycleRecords++ < 64) fs.appendFileSync(lifecycleFile, JSON.stringify(value) + '\n');
};
const chatChunk = (delta, finish_reason = null) => ({ id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason }] });

// One entry per provider API: the harness home, its shell tool, the marker
// that a request already carries a tool result, and the streamed reply.
const APIS = [
  {
    route: '/v1/messages', home: 'claude-home', tool: 'Bash', result: '"tool_result"',
    reply: (res, call) => sse(res, [
      ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, usage } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: call ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } : { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: call ? { type: 'input_json_delta', partial_json: '{"command":"true","description":"Hook smoke"}' } : { type: 'text_delta', text: 'ok' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }],
      ['message_stop', { type: 'message_stop' }],
    ]),
  },
  {
    route: '/v1/responses', home: 'codex-home', tool: 'exec_command', result: '"function_call_output"',
    reply: (res, call) => {
      const item = call
        ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"true"}', status: 'completed' }
        : { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
      const response = { id: 'resp_1', object: 'response', status: 'completed', model: 'test', output: [item], usage: { ...usage, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      sse(res, [
        ['response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }],
        ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
        ['response.completed', { type: 'response.completed', response }],
      ]);
    },
  },
  {
    route: '/v1beta/models', home: 'agy-home', tool: 'run_command', result: '"functionResponse"',
    reply: (res, call) => sse(res, [['', {
      candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [call
        ? { functionCall: { name: 'run_command', args: { CommandLine: 'true', WaitMsBeforeAsync: 5000, toolSummary: 'Hook smoke' } } }
        : { text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'test',
    }]]),
  },
  {
    route: '/v1/chat/completions', home: 'pi-home', tool: 'bash', result: '"role":"tool"',
    reply: (res, call) => sse(res, [
      ['', chatChunk(call
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"true"}' } }] }
        : { role: 'assistant', content: 'ok' })],
      ['', { ...chatChunk({}, call ? 'tool_calls' : 'stop'), usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }],
      ['', '[DONE]'],
    ]),
  },
];
const server = http.createServer((req, res) => {
  // Only the mock provider's lifecycle is diagnostic: never retain headers,
  // model inputs, outputs, or arbitrary request URLs.
  const api = APIS.find(({ route }) => req.url.startsWith(route));
  const route = api?.route ?? 'unknown';
  record({ route, stage: 'request' });
  res.on('finish', () => record({ route, stage: 'response', status: res.statusCode, completed: true }));
  res.on('close', () => record({ route, stage: 'closed', completed: res.writableFinished }));
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    if (!api) {
      res.writeHead(404);
      return res.end();
    }
    const answered = body.includes(api.result);
    const call = body.includes(`"${api.tool}"`) && !answered;
    // Blocks this single-client server until the hook event has shipped.
    if (call || answered) {
      const kind = call ? 'prompt' : 'tool';
      record({ route, stage: `await-${kind}`, status: spawnSync('bash', [paceHookEvents, `${homes}/${api.home}`, kind], { stdio: 'ignore' }).status });
    }
    api.reply(res, call);
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));
JS
node "$tmp/provider.mjs" "$tmp/port" "$tmp/provider-lifecycle.ndjson" "$tmp" \
  "$(dirname "${BASH_SOURCE[0]}")/pace-hook-events.sh" &
server_pid=$!
deadline=$((SECONDS + 30))
while [ ! -s "$tmp/port" ]; do
  kill -0 "$server_pid" 2>/dev/null || fail "localhost provider exited before becoming ready"
  [ "$SECONDS" -lt "$deadline" ] || fail "localhost provider did not start"
  sleep 0.1
done
base_url="http://127.0.0.1:$(cat "$tmp/port")/v1"

# Every runtime gets its own clean home, so each spool holds one session.
# Disallow outbound HTTP(S) git remotes so no CLI background git task hangs the
# offline smoke when running on a networked CI host (#3421).
run_env() {
  local home="$1"
  shift
  env -i PATH="$tmp/bin:$PATH" HOME="$home" TMPDIR="$tmp" \
    GIT_TERMINAL_PROMPT=0 \
    GIT_CONFIG_COUNT=2 \
    GIT_CONFIG_KEY_0=protocol.https.allow \
    GIT_CONFIG_VALUE_0=never \
    GIT_CONFIG_KEY_1=protocol.http.allow \
    GIT_CONFIG_VALUE_1=never \
    LCARS_RUN_ID=hook-test-run LCARS_REPO=hook-test/repo LCARS_ISSUE_NUMBER=7 \
    "$@"
}

source "$(dirname "${BASH_SOURCE[0]}")/hook-telemetry-assertions.sh"

# --- Claude Code ------------------------------------------------------------
claude_home="$tmp/claude-home"
mkdir -p "$claude_home"
run_env "$claude_home" lcars integration install claude --only hooks > /dev/null ||
  fail "lcars integration install claude failed"
# A marker hook beside ours tells "Claude Code skipped SessionEnd hooks"
# apart from "our end hook failed". `claude -p` skips them entirely when it
# exits with an async Stop hook still running, which on a 2-CPU runner was
# every run until our Stop entry became synchronous.
jq --arg marker "$tmp/claude-session-end-ran" \
  '.hooks.SessionEnd += [{ hooks: [{ type: "command", command: "touch \($marker)" }] }]' \
  "$claude_home/.claude/settings.json" > "$tmp/settings.json"
mv "$tmp/settings.json" "$claude_home/.claude/settings.json"
(
  cd "$tmp/work"
  run_env "$claude_home" ANTHROPIC_BASE_URL="${base_url%/v1}" ANTHROPIC_API_KEY=hook-test \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    timeout -k 2s "${run_timeout_seconds}s" "$claude_bin" --dangerously-skip-permissions -p "say ok" < /dev/null
) > "$tmp/claude.out" 2>&1 || {
  status=$?
  cat "$tmp/claude.out" >&2
  fail "claude -p exited $status against the localhost provider"
}
printf '0\n' > "$tmp/claude-code.exit"
[ -e "$tmp/claude-session-end-ran" ] ||
  fail "claude -p ran no SessionEnd hooks (an async hook still running at exit?)"
await_kinds "$claude_home" claude-code start prompt tool stop end
check_events "$claude_home" claude-code

# A turn that ends in an API error runs StopFailure instead of Stop. The
# provider answers 404 outside its own routes, which the CLI does not retry.
failed_home="$tmp/claude-failed-home"
mkdir -p "$failed_home"
run_env "$failed_home" lcars integration install claude > /dev/null ||
  fail "lcars integration install claude failed"
if (
  cd "$tmp/work"
  run_env "$failed_home" ANTHROPIC_BASE_URL="${base_url%/v1}/failing" ANTHROPIC_API_KEY=hook-test \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    timeout -k 2s "${run_timeout_seconds}s" "$claude_bin" -p "say ok" < /dev/null
) > "$tmp/claude.out" 2>&1; then
  fail "claude -p succeeded against a failing provider"
fi
# The CLI runs SessionEnd beside this hook and can kill the hook before it
# records anything, so the failure is its own event or is carried by the end,
# which reads it from the transcript.
deadline=$((SECONDS + event_timeout_seconds))
until spooled "$failed_home" | jq -se '
  any(.[]; .stopFailure.reason == "model_not_found") and .[-1].kind == "end"
  and all(.[]; .runner.runId == "hook-test-run")
  and ([.[].sessionId] | unique | length) == 1
' > /dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    spooled "$failed_home" | jq -c '{seq, kind, stopFailure}' >&2
    fail "claude-code did not record its failed turn"
  fi
  sleep 0.5
done
echo "ok: claude-code failed turn $(spooled "$failed_home" | jq -sr 'map(.kind) | join(",")')"

# --- Codex ------------------------------------------------------------------
codex_home="$tmp/codex-home"
mkdir -p "$codex_home/.codex"
# Disable Codex plugin sync so `codex exec` never spawns a detached background
# `git fetch https://github.com/openai/plugins.git` into $CODEX_HOME/.codex/.tmp
# holding TMPDIR past the 30 s drain deadline on networked CI runners (#3421).
cat > "$codex_home/.codex/config.toml" <<TOML
model = "test"
model_provider = "hook-test"
[features]
plugins = false
[model_providers.hook-test]
name = "hook-test"
base_url = "$base_url"
wire_api = "responses"
env_key = "HOOK_TEST_KEY"
TOML
run_env "$codex_home" lcars integration install codex --only hooks > /dev/null ||
  fail "lcars integration install codex failed"
# Same flags hook-telemetry-bootstrap.sh passes on a dispatched runner.
(
  cd "$tmp/work"
  run_env "$codex_home" HOOK_TEST_KEY=hook-test \
    timeout -k 2s "${run_timeout_seconds}s" "$codex_bin" exec \
    --enable hooks --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox \
    --skip-git-repo-check "say ok" < /dev/null
) > "$tmp/codex.out" 2>&1 || {
  status=$?
  cat "$tmp/codex.out" >&2
  fail "codex exec exited $status against the localhost provider"
}
printf '0\n' > "$tmp/codex.exit"
# Codex kills a SessionEnd hook at 3 s, so the stub hands the end to a
# detached client (integration.ts, #2827); this waits for that client.
await_kinds "$codex_home" codex start prompt tool stop end
check_events "$codex_home" codex
# The client releases the payload the runner drain waits on once spooled.
inflight="$codex_home/.local/state/agent-lcars/hook-inflight"
deadline=$((SECONDS + event_timeout_seconds))
while compgen -G "$inflight/*" > /dev/null; do
  [ "$SECONDS" -lt "$deadline" ] || fail "codex SessionEnd client left its payload in $inflight"
  sleep 0.5
done

# --- Antigravity --------------------------------------------------------------
# A Gemini API key and base URL replace the account login, so nothing signs in.
# Outside the image build the network is up: without the variable below, agy
# starts a detached updater that can outlive the test.
agy_home="$tmp/agy-home"
mkdir -p "$agy_home/.gemini/antigravity-cli"
printf '{"modelProvider":"gemini"}\n' > "$agy_home/.gemini/antigravity-cli/settings.json"
run_env "$agy_home" lcars integration install agy --only hooks > /dev/null ||
  fail "lcars integration install agy failed"
(
  cd "$tmp/work"
  run_env "$agy_home" GEMINI_API_KEY=hook-test GOOGLE_GEMINI_BASE_URL="${base_url%/v1}" \
    AGY_CLI_DISABLE_AUTO_UPDATE=true \
    timeout -k 2s "${run_timeout_seconds}s" "$agy_bin" \
    --dangerously-skip-permissions -p "say ok" < /dev/null
) > "$tmp/antigravity.out" 2>&1 || {
  status=$?
  cat "$tmp/antigravity.out" >&2
  fail "agy -p exited $status against the localhost provider"
}
printf '0\n' > "$tmp/antigravity.exit"
# Antigravity has no session end event.
await_kinds "$agy_home" antigravity start prompt tool stop
check_events "$agy_home" antigravity

# --- Pi -----------------------------------------------------------------------
pi_home="$tmp/pi-home"
mkdir -p "$pi_home/.pi/agent"
cat > "$pi_home/.pi/agent/models.json" <<JSON
{"providers":{"hook-test":{"baseUrl":"$base_url","api":"openai-completions","apiKey":"hook-test",
"models":[{"id":"test","contextWindow":64000,"maxTokens":1024}]}}}
JSON
run_env "$pi_home" lcars integration install pi --only hooks > /dev/null ||
  fail "lcars integration install pi failed"
(
  cd "$tmp/work"
  run_env "$pi_home" timeout -k 2s "${run_timeout_seconds}s" "$pi_bin" \
    --offline --no-approve --no-mcp --provider hook-test --model test \
    --print -- "say ok" < /dev/null
) > "$tmp/pi.out" 2>&1 || {
  status=$?
  cat "$tmp/pi.out" >&2
  fail "pi --print exited $status against the localhost provider"
}
printf '0\n' > "$tmp/pi.exit"
await_kinds "$pi_home" pi start prompt tool stop end
check_events "$pi_home" pi

# The continuation fixture owns OpenCode's real framework run and telemetry
# assertions together. Clear the EXIT trap first so a refused cleanup does not
# run a second 30 s drain on exit, then retire these clients before transferring
# cleanup ownership; a refused OpenCode drain must not acknowledge safe removal
# of shared bundles.
trap - EXIT
cleanup
exec bash "$(dirname "${BASH_SOURCE[0]}")/opencode-continuation.test.sh"
