#!/usr/bin/env bash
# Contract tests for opencode.json and the OpenCode plugin folders.
#
# Every failure mode below is silent in production: OpenCode does not error on
# a missing instructions file or a mis-scoped prompt, it just sends a
# different system message, and the only symptom is an agent that behaves
# worse for reasons nothing logs.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config="$repo_root/agents/opencode/opencode.json"
runner_dockerfile="$repo_root/apps/runner-autoscaler/runner-image/Dockerfile"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

test -f "$config" || fail "opencode.json is missing"
jq -e . "$config" >/dev/null || fail "opencode.json is not valid JSON"

# --- instructions files must exist -------------------------------------------
mapfile -t instruction_paths < <(jq -r '.instructions[]? // empty' "$config")
if [ "${#instruction_paths[@]}" -eq 0 ]; then
  fail "opencode.json declares no instructions; the standing orders reach the model through that field (#1242)"
fi
config_dir="$(dirname "$config")"
for path in "${instruction_paths[@]}"; do
  case "$path" in
    http://* | https://*) continue ;;
    '~/.config/opencode/'*) path="$config_dir/${path##*/}" ;;
    *) path="$config_dir/$path" ;;
  esac
  test -f "$path" ||
    fail "instructions entry '$path' does not exist; OpenCode drops missing files silently"
done
jq -e '.instructions == ["~/.config/opencode/instructions.md"]' "$config" >/dev/null ||
  fail "runner-global instructions must use a home-relative path; ./ resolves from each workspace and is silently dropped"

# --- the standing orders must still say the thing they exist to say ----------
orders="$repo_root/agents/opencode/instructions.md"
test -f "$orders" || fail "agents/opencode/instructions.md is missing"
grep -Fq "Commit and push at the first working slice" "$orders" ||
  fail "the standing orders no longer carry the commit-early rule they exist for"

# --- model routing -------------------------------------------------------------
# Without the allowlist OpenCode may route title or fallback calls to its own
# hosted providers (including free Zen models) outside LiteLLM. The base
# config sends no reasoning effort, so the lane applies the model's default;
# the runner adds the bounded review budget in review mode only.
jq -e '.enabled_providers == ["homelab"] and .small_model == "homelab/default"' "$config" >/dev/null ||
  fail "opencode.json must allow only the homelab provider and use homelab/default as small_model"
jq -e '(.provider.homelab.models.default.options.reasoningEffort // null) == null' "$config" >/dev/null ||
  fail "opencode.json must leave reasoning effort to the model default; review mode adds its own budget"

# --- plugin folders & permissions --------------------------------------------
jq -e '.plugin == ["./context-lifecycle", "./lcars-telemetry", "./hindsight"]' "$config" >/dev/null ||
  fail "opencode.json must load the three folder plugins (./context-lifecycle, ./lcars-telemetry, ./hindsight)"
jq -e '.permission.task == "deny" and .permission.subagent == "deny" and .permission.execute == "deny" and .permission.question == "deny" and .permission.generate_image == "deny"' "$config" >/dev/null ||
  fail "opencode.json must deny subagent/task delegation, Code Mode execute, interactive questions, and image generation by default"

jq -e '.automations == false' "$config" "$config_dir/review-overlay-v2.json" |
  jq -es '. == [true, true]' >/dev/null ||
  fail "the runner configuration and v2 review overlay must disable automations"

for plugin_name in context-lifecycle lcars-telemetry hindsight; do
  plugin_dir="$repo_root/agents/opencode/$plugin_name"
  test -f "$plugin_dir/index.js" || fail "agents/opencode/$plugin_name/index.js is missing"
  jq -e '.type == "module" and .main == "./index.js"' "$plugin_dir/package.json" >/dev/null ||
    fail "agents/opencode/$plugin_name/package.json must be an ES module whose main is ./index.js"
done

# Protect request history and authoritative instructions at the plugin boundary.
node "$repo_root/tools/opencode-context.test.mjs"
python3 "$repo_root/tools/opencode-continuation-exit.test.py"
grep -Fq '/repo/agents/opencode/context-lifecycle' "$runner_dockerfile" ||
  fail "runner image no longer installs the context lifecycle plugin"
python3 - "$runner_dockerfile" "$repo_root/apps/runner-autoscaler/runner-image/hook-telemetry.test.sh" <<'PYTHON'
import pathlib, sys
image, hook = (pathlib.Path(name).read_text() for name in sys.argv[1:])
logical = ' '.join(image.replace('\\\n', '').split())
expected = ('RUN --network=none python3 /usr/local/lib/agent-lcars/drain-hook-test-clients.test.py && '
  'case "$(uname -m)" in aarch64 | arm64) claude --version && codex --version && agy --version && pi --version && opencode --version ;; '
  '*) bash /usr/local/lib/agent-lcars/hook-telemetry.test.sh ;; esac')
assert expected in logical, 'runner image must execute the full hook gate on native builds without registry access'
assert hook.rstrip().splitlines()[-1] == 'exec bash "$(dirname "${BASH_SOURCE[0]}")/opencode-continuation.test.sh"', 'full hook gate must unconditionally transfer to real OpenCode continuation'
PYTHON

# --- agent.*.prompt must stay unset ------------------------------------------
if jq -e '.agent // {} | to_entries | map(select(.value.prompt)) | length > 0' "$config" >/dev/null; then
  fail "agent.*.prompt REPLACES OpenCode's stock system prompt - use .instructions to add text"
fi

# Explicit input plus headroom must fit the backend.
jq -e '
  .compaction.reserved as $reserved |
  .provider.homelab.models | to_entries | all(.[].value.limit;
    .input > $reserved and (.input - $reserved) > 50000 and
    .input + .output < .context and .output >= 4096)
' "$config" >/dev/null || fail "model limits lack a usable explicit input budget and backend headroom"

# Thinking and the answer share the output limit; thinking gets at most half.
jq -e '
  .provider.homelab.models | to_entries | all(.[].value;
    .options.thinking_token_budget > 0 and
    .options.thinking_token_budget * 2 <= .limit.output)
' "$config" >/dev/null || fail "every model needs a thinking budget that leaves half its output limit for the answer"

# --- the runner owns the shared configuration --------------------------------
jq -e '.provider.homelab.options.apiKey == "{file:/run/secrets/opencode-llm-api-key}"' "$config" >/dev/null ||
  fail "the OpenCode provider must read its LiteLLM key from the file mount, never an agent-inherited environment variable"
jq -e '.skills == ["/opt/repo-tools/plugins/repo-tools/skills",
  "/home/runner/.claude/plugins/marketplaces/egm/skills",
  "/home/runner/.claude/plugins/marketplaces/googlechrome/skills",
  "/home/runner/.claude/plugins/marketplaces/goland-claude-marketplace/plugin/skills"]' "$config" >/dev/null ||
  fail "OpenCode must load repo-tools skills from the shared runner checkout and the upstream guidance plugins from the runner's Claude marketplace checkouts"
grep -Fq '/repo/agents/opencode/opencode.json' "$runner_dockerfile" ||
  fail "runner image no longer installs the shared opencode.json"
grep -Fq '/home/runner/.config/opencode/' "$runner_dockerfile" ||
  fail "runner image does not install opencode.json at the runner global config path"
grep -Fq '/repo/agents/opencode/instructions.md' "$runner_dockerfile" ||
  fail "runner image no longer installs the OpenCode standing instructions"
grep -Fq '/home/runner/.config/opencode/lcars-telemetry' "$runner_dockerfile" ||
  fail "runner image does not install the OpenCode hook telemetry plugin beside opencode.json"
grep -Fq '/home/runner/.config/opencode/hindsight' "$runner_dockerfile" ||
  fail "runner image does not install the OpenCode Hindsight plugin beside opencode.json"
if grep -Fq '/home/runner/.config/opencode/node_modules' "$runner_dockerfile" ||
  [ -e "$repo_root/agents/opencode/package.json" ]; then
  fail "OpenCode 2 loads the fleet plugins without a baked plugin SDK; pin only the CLI"
fi

hindsight="$repo_root/agents/opencode/hindsight/index.js"
HINDSIGHT_DISABLED=true node --input-type=module - "$hindsight" <<'NODE' ||
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const plugin = await import(pathToFileURL(process.argv[2]).href);
assert.equal(await plugin.default.setup({}), undefined);
NODE
  fail "hindsight plugin must be inert when HINDSIGHT_DISABLED=true"
HINDSIGHT_CONFIG="/nonexistent/hindsight/coding-agent.json" node --input-type=module - "$hindsight" <<'NODE' ||
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const plugin = await import(pathToFileURL(process.argv[2]).href);
assert.equal(await plugin.default.setup({}), undefined);
NODE
  fail "hindsight plugin must be inert when coding-agent.json is absent"

telemetry="$repo_root/agents/opencode/lcars-telemetry/index.js"
LCARS_RUN_ID=run-fixture LCARS_TELEMETRY_CREDENTIALS_FILE= node --input-type=module - "$telemetry" <<'NODE' ||
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const plugin = await import(pathToFileURL(process.argv[2]).href);
assert.equal(await plugin.default.setup({}), undefined);
NODE
  fail "lcars-telemetry must be inert on a runner without hook telemetry"

# Event mapping, throttling, subagent skip, report coalescing, and snapshot
# hygiene.
plugin_tmp="$(mktemp -d)"
mkdir -p "$plugin_tmp/home/.local/bin" "$plugin_tmp/tmp" "$plugin_tmp/capture" \
  "$plugin_tmp/tmp/lcars-opencode-stale01" "$plugin_tmp/tmp/lcars-opencode-fresh01"
touch -d '1 hour ago' "$plugin_tmp/tmp/lcars-opencode-stale01"
# Each fake client names its capture by the plugin's hand-off order
# (LCARS_TEST_SEQ, set by the spawn wrapper below), not by when the detached
# process happens to run: under load a later client can start first.
cat > "$plugin_tmp/home/.local/bin/lcars" <<'FAKE'
#!/bin/sh
n="$LCARS_TEST_SEQ"
cat > "$CAPTURE_DIR/$n.pending"
snapshot="$(jq -r '.transcript_path // empty' "$CAPTURE_DIR/$n.pending")"
case "$snapshot" in
  "$TMPDIR"/lcars-opencode-*/export.json)
    cp "$snapshot" "$CAPTURE_DIR/$n.snapshot"
    rm -rf "$(dirname "$snapshot")"
    ;;
esac
mv "$CAPTURE_DIR/$n.pending" "$CAPTURE_DIR/$n.payload"
FAKE
chmod +x "$plugin_tmp/home/.local/bin/lcars"
HOME="$plugin_tmp/home" TMPDIR="$plugin_tmp/tmp" CAPTURE_DIR="$plugin_tmp/capture" \
  LCARS_RUN_ID= node --input-type=module - "$telemetry" <<'NODE' ||
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const capture = process.env.CAPTURE_DIR;
const sessions = {
  ses_main: { id: 'ses_main', location: { directory: '/work/main' } },
  ses_child: { id: 'ses_child', parentID: 'ses_main', location: { directory: '/work/main' } },
};
// Number every client the plugin starts, in the order it starts them.
let spawned = 0;
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) =>
  spawn(command, args, {
    ...options,
    env: { ...process.env, LCARS_TEST_SEQ: String(++spawned).padStart(4, '0') },
  });
syncBuiltinESMExports();
let contextCalls = 0;
let releaseGet;
let getHeld;
const held = new Promise((resolve) => { getHeld = resolve; });
let holdGet = false;
const queue = [];
let wake;
// Resolves once the plugin has handled every pushed event: the subscription
// only blocks after the consumer asked for the next event.
let drained;
const eventsHandled = () => new Promise((resolve) => { drained = resolve; });
const push = (type, data) => {
  queue.push({ type, data });
  wake?.();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const payloads = () =>
  readdirSync(capture)
    .filter((name) => name.endsWith('.payload'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(capture, name), 'utf8')));
async function until(count) {
  for (let i = 0; i < 200 && payloads().length < count; i++) await sleep(25);
  assert.equal(payloads().length, count);
}

const module = await import(pathToFileURL(process.argv[2]).href);
const cleanup = await module.default.setup({
  location: { directory: '/fallback' },
  session: {
    get: async ({ sessionID }) => {
      const session = sessions[sessionID];
      if (holdGet) {
        const release = new Promise((resolve) => { releaseGet = resolve; });
        getHeld();
        await release;
      }
      return session;
    },
    context: async () => {
      contextCalls += 1;
      return [{ id: 'msg_1', type: 'user', content: [{ type: 'text', text: 'hi' }] }];
    },
  },
  event: {
    subscribe: async function* ({ signal }) {
      while (!signal?.aborted) {
        while (queue.length > 0) yield queue.shift();
        drained?.();
        await new Promise((resolve) => {
          wake = resolve;
          signal?.addEventListener('abort', resolve, { once: true });
        });
      }
    },
  },
});

push('session.created', { sessionID: 'ses_child', parentID: 'ses_main' });
push('session.execution.succeeded', { sessionID: 'ses_child' });
push('session.execution.started', { sessionID: 'ses_main' });
await until(1);
push('session.inbox.delivered', { sessionID: 'ses_main', inboxID: 'inb_1' });
await until(2);
push('session.inbox.delivered', { sessionID: 'ses_main', inboxID: 'inb_1' });
push('session.tool.success', { sessionID: 'ses_main' });
await until(3);
push('session.tool.success', { sessionID: 'ses_main' });
push('session.execution.succeeded', { sessionID: 'ses_main' });
await until(4);
// A Stop in flight holds the session lookup; the SessionEnd queued behind it
// outranks a later Stop.
holdGet = true;
push('session.execution.succeeded', { sessionID: 'ses_main' });
await held;
holdGet = false;
delete sessions.ses_main;
let handled = eventsHandled();
push('session.deleted', { sessionID: 'ses_main', location: { directory: '/work/main' } });
push('session.idle', { sessionID: 'ses_main' });
await handled;
releaseGet();
await cleanup();
// cleanup() drained every report, so no client can start after this point.
assert.equal(spawned, 6);
await until(6);

assert.deepEqual(
  payloads().map((p) => p.hook_event_name),
  ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'Stop', 'SessionEnd'],
);
for (const payload of payloads()) {
  assert.equal(payload.session_id, 'ses_main');
  assert.equal(payload.cwd, '/work/main');
  if (payload.hook_event_name === 'SessionEnd') {
    assert.equal(payload.transcript_path, undefined);
  } else {
    assert.match(payload.transcript_path, /lcars-opencode-[A-Za-z0-9]{6}\/export\.json$/);
  }
}
const snapshot = JSON.parse(
  readFileSync(join(capture, readdirSync(capture).find((n) => n.endsWith('.snapshot'))), 'utf8'),
);
assert.equal(snapshot.info.id, 'ses_main');
assert.equal(snapshot.messages.length, 1);
assert.equal(contextCalls, 5);
assert.deepEqual(
  readdirSync(process.env.TMPDIR).filter((n) => n.startsWith('lcars-opencode-')),
  ['lcars-opencode-fresh01'],
);
NODE
  fail "lcars-telemetry event handling regressed"
rm -rf "$plugin_tmp"

grep -Fq 'https://github.com/jlapenna/repo-tools.git' "$runner_dockerfile" ||
  fail "runner image no longer clones repo-tools for OpenCode"
grep -Fq 'git init /opt/repo-tools' "$runner_dockerfile" ||
  fail "runner image no longer checks out repo-tools at /opt/repo-tools for OpenCode"
grep -Fq '/opt/runner-clis/node_modules/@opencode/' "$runner_dockerfile" ||
  fail "runner image must install OpenCode from its locked npm manifest"
if grep -Fq 'https://opencode.ai/install' "$runner_dockerfile"; then
  fail "runner image must not use a mutable action installer as root"
fi
echo "opencode-config: ok"
