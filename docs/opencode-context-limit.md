# Local-model limits for OpenCode and Pi

The shared runner runs its pinned OpenCode version against `homelab/default`,
currently Qwen3.8 Flash Next on the two-Spark vLLM lane. Model capacity and
the desired working-set size are separate:

| Setting                        | Tokens | Purpose                                           |
| ------------------------------ | -----: | ------------------------------------------------- |
| `limit.context`                | 262144 | Current serving process capacity                  |
| `limit.input`                  | 110000 | Explicit input budget before compaction reserve   |
| `compaction.reserved`          |  30000 | Headroom for tool batches and continuation        |
| Effective compaction threshold |  80000 | `input - reserved` in the pinned runtime          |
| `limit.output`                 |  16384 | Thinking and answer together, per working turn    |
| `thinking_token_budget`        |   8192 | Thinking allowance inside `limit.output`          |
| Compaction output ceiling      |   4096 | Bounds summary generation (`<= 4096` on the wire) |

These are runner settings, not workstation or LiteLLM routing changes. The
agent execution budget remains the runner's 80-minute budget. Nothing changes the task's feature scope.

## Thinking budget

Thinking and the answer share one output limit, and the lane's default effort
does not bound thinking. In 49 archived runs from 2026-11-27 to 2026-12-25, 41
working turns spent the whole former limit of 8,192 tokens on thinking and
returned nothing, about two hours of model time.

Every request therefore carries `thinking_token_budget`. The lane's vLLM engine
ends the thinking block when it reaches that count, so at least half of the
output limit is left for text or a tool call. An effort level alone does not do
this. OpenCode sends the key from the model's `options` in
`agents/opencode/opencode.json` unchanged. The field name belongs to the engine:
change it there and in `pi-models.json` if the lane moves to another one (SGLang
calls it `thinking_budget`). The image build checks that the pinned OpenCode
sends both shipped values.

As a backstop for a lane that stops enforcing the budget, if two consecutive
working turns still end at the output limit with reasoning only, the
context-lifecycle plugin disables thinking on the next automatic continuation
in that session. This consumes the existing continuation budget and never
reruns a tool, starts a new job or extends the deadline. Compaction keeps its
separate limit.

## Pi on the same model

Pi's dispatched runs use the same `homelab/default` lane with their own limits,
in `apps/runner-autoscaler/runner-image/pi-models.json` and the launch
arguments in `direct-runner.sh`:

| Setting                    | Value    | Purpose                                         |
| -------------------------- | -------- | ----------------------------------------------- |
| `contextWindow`            | 110000   | Working set; Pi compacts 16,384 tokens below it |
| `maxTokens`                | 16384    | Thinking and answer together, per model call    |
| `reasoning`, `--thinking`  | `medium` | Pi sends the effort and its 8,192-token budget  |
| `thinkingTokenBudgetField` | set      | Sends the budget as `thinking_token_budget`     |

The [thinking budget](#thinking-budget) works as it does for OpenCode. Near the compaction threshold Pi lowers `maxTokens` to what fits in
`contextWindow`; about 4,000 tokens then remain for the answer.

Unlike OpenCode, Pi ends the run when a model call stops at its output limit
with no answer, so one call spent on thinking loses the whole run. An effort
level alone does not bound thinking; the budget does. Always pass `--thinking`:
a resumed session otherwise restores the level it recorded, and `off` sends
neither an effort nor a budget, which leaves the lane at its unbounded default.

## Sizing the threshold

Measured on OpenCode 2.3.2
(`opencode run --standalone -m homelab/default --auto` inside `agent-lcars` with the runner's `instructions.md`, `AGENTS.md`, skills, and
permissions `task: deny`, `subagent: deny`, `execute: deny`, `question: deny`,
`experimental_image_generate: deny`), the initial working request is **64,575
bytes** (~16,144–18,450 tokens): **51,539 bytes** in the system message plus
**12,876 bytes** across the 17 enabled tool schemas (`edit`, `glob`, `grep`,
`opencode_list_mcp_resources`, `opencode_models`,
`opencode_read_mcp_resource`, `opencode_session_move`,
`opencode_session_rename`, `opencode_worktree_create`,
`opencode_worktree_list`, `opencode_worktree_remove`, `read`, `shell`,
`skill`, `webfetch`, `websearch`, `write`; `execute` Code Mode is denied), leaving
~61,550–63,850 tokens of working headroom before the 80,000-token compaction
trigger (`limit.input: 110000` minus `compaction.reserved: 30000`).

OpenCode's compaction trigger uses `input - reserved` when an explicit input
limit exists and otherwise `context - maxOutputTokens` (ignoring `reserved`)
(last verified on OpenCode 2.3.2), so the input limit is set explicitly. It
checks completed-response usage; this is not a hard admission ceiling on the next
request. Large tool batches can overshoot.

The previous 60k justification concerned a DeepSeek `ds4-serve` serial fallback
that rejected prompts above 64k in August. It does not describe today's Qwen
lane. Read-only process inspection confirmed `--context-length 262144`,
`--max-running-requests 8`, tensor parallelism 2, and two nodes. Two serial
synthetic requests to that serving process accepted 142,907 and 226,907 input
tokens and returned two output tokens in 49.46 and 34.20 seconds respectively.
These probes establish service above the former cliff, **not** eight-request
throughput, real coding quality, or an optimal threshold. The 80k working
threshold is a conservative initial operating point below those probes, with
substantial capacity left for overshoot. Re-evaluate it from delivered work
and latency after rollout; do not equate the advertised capacity with the
appropriate compaction trigger.

## Instruction identity and active read history

A nested task worktree can contain the same root `AGENTS.md` as the primary
checkout. The instance's system prompt already includes the primary document,
but OpenCode discovers the worktree copy as another instruction path. After
compaction discards its loaded-path metadata, that copy is attached again.
In #5473, these attachments accounted for 52.5% of read-output characters; in
successful #5465, 73.8%. A capped 60-line read still returned 62,868 characters.

`agents/opencode/context-lifecycle/` is an OpenCode plugin (`index.js`,
using `ctx.session.hook("context" | "compaction")` and
`ctx.event.subscribe`). It recognizes instruction files actually present in
the working system prompt and verifies their current bytes before omitting an
exactly identical attached copy from a request (synthetic user messages
carrying `metadata.instruction.paths`). Different child rules, changed documents, and
prefix-only matches remain. It keeps source paths and instruction metadata.
Summary requests do not reset working instruction identity. It does not rewrite
source files or persistently delete tool results.

The same request-local hook retains the latest two assistant messages' reads
and a 96,000-byte budget of source-code read content, walking newest first.
Instructions, Markdown policy/working notes, dispatch JSON, and unknown file
formats are exempt. Older read bodies leave the active request with a recovery notice;
original arguments and complete native session history remain available. This
runs between tool turns, whereas the pinned runtime's normal pruning runs
when its autonomous loop exits. Non-read results, errors, skills, user prompts,
and unfinished tool calls are untouched. The byte budget is an approximate
working-set policy, not a tokenizer estimate or hard overall request limit;
recent reads can exceed it.

The hard 120-line plugin has been removed. Native OpenCode read limits and
explicit larger ranges work normally. Reducing every read to small slices did
not control appended instructions and could force additional calls.

## Compaction and continuation

The compaction hook adds a short handoff instruction without replacing the
native summary prompt. It requests at most 600 words prioritizing objective,
deliverable, worktree/claim, edits/tests, unresolved questions, and next action.
Compaction output is bounded at `<= 4096` tokens (OpenCode defaults summary
requests to `1024` completion tokens and `ctx.session.hook("compaction")`
enforces `Math.min(maxTokens ?? 4096, 4096)`), leaving working turns
unchanged. The word count is
model guidance; the token ceiling is sent on the wire. This bounds cost but is
not a guarantee of summary completeness or model obedience.

Summary requests carry `reasoning_effort: "none"`: the compaction hook turns
thinking off so the whole ceiling goes to the summary. With the lane's default
effort, a homelab `hindsight-dream` compaction spent all 4096 tokens reasoning
and wrote nothing, which fails the run with "Compaction summary reached the
output token limit" (homelab#4573). Working turns are unchanged: review runs
carry `reasoning_effort: "medium"`; other modes send no effort, so the lane
applies the model's default. Reasoning tokens count against the same
output ceiling. Measured 2026-11-29: on a 13,321-token compaction prompt capped
at 1,024 output tokens, the default spent 446 reasoning tokens and wrote 288
words, and `medium` 194 and 373 words. On a short reasoning prompt the default
spent 828 reasoning tokens, `medium` 455, and explicit `xhigh` exhausted a
12,000-token budget without answering, so do not pin `xhigh`.

Standing instructions remain home-relative so they load in every workspace
(#1947). The agent should use its working note after compaction and continue
the pending action. Observed summaries retained detailed plans even in failed
runs; repeated inspection is not proof that all task state was forgotten.

## Verification and runtime acceptance

`tools/opencode-config.test.sh` is consumed by required CI. It exercises
instruction equivalence, changed/scoped rules, session separation, active
read-history retention, and output-budget behavior at the plugin's
`setup(ctx)` hooks. The image build's `opencode-continuation.test.sh`
gate runs the actual pinned CLI against a localhost deterministic provider,
using duplicate worktree instructions and a distinct child rule. Wire
assertions cover instructions exactly once before and after compaction,
preserved child rules, explicit reads above 120 lines, standing instructions,
continuation, the summary token ceiling, and the summary's disabled reasoning. It uses no production credentials
or model inference.

After publishing, inspect natural runs on the exact image digest. Compare time
to first edit/commit, commits and PRs per wall-clock hour, summary wall time,
input usage, repeated unchanged ranges, and serving errors/load. Compare like
workloads with one variable changed at a time when tuning further. A lower
compactions-per-step ratio alone is not evidence of useful delivery. Keep
#1942's natural-run acceptance separate from the framework and capacity probes.
