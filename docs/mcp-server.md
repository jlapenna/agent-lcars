# LCARS MCP server

`lcars mcp <runtime>` is a stdio [Model Context Protocol](https://modelcontextprotocol.io)
server that gives a coding session typed tools for the LCARS operations it
otherwise runs as shell commands. It ships in the workstation CLI archive and
the runner image beside the other `lcars` bundles. `<runtime>` is one of
`claude`, `codex`, `opencode`, `agy` or `pi`, and names the harness that
started the server.

`lcars integration` does not register the server in a harness yet; until it
does, add it to the harness's own MCP configuration.

The server is another front end to the `lcars` commands, not a second
implementation. A tool turns its input into the arguments of the command
below, runs that command's own function in process, and returns what it
printed. Validation, transport, authorization and the
[privacy gate](hooks-telemetry-design.md#41-client-lcars-hook) are the
command's.

## 1. Tools

| Tool                    | Command                          | Owner of the behavior                                                                  |
| ----------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `watch`                 | `lcars watch <key>`              | [Event subscriptions](event-subscriptions.md)                                          |
| `list_watches`          | `lcars watches`                  | [Event subscriptions](event-subscriptions.md)                                          |
| `unwatch`               | `lcars unwatch <id>`             | [Event subscriptions](event-subscriptions.md)                                          |
| `publish_artifact`      | `lcars artifact publish outline` | [Artifacts §5](artifacts.md#5-cli-collaboration-loop-and-extensibility-seam)           |
| `publish_blob`          | `lcars artifact publish garage`  | [Artifacts §5](artifacts.md#5-cli-collaboration-loop-and-extensibility-seam)           |
| `register_artifact`     | `lcars artifact register`        | [Artifacts §5](artifacts.md#5-cli-collaboration-loop-and-extensibility-seam)           |
| `get_artifact_feedback` | `lcars artifact feedback`        | [Artifacts §5.1](artifacts.md#51-caller-side-feedback-envelope-and-open-anchor-schema) |
| `list_artifacts`        | `lcars artifact list`            | [Artifacts §5](artifacts.md#5-cli-collaboration-loop-and-extensibility-seam)           |
| `set_session_title`     | `lcars session title`            | `lcars-session-updates` skill                                                          |
| `set_session_status`    | `lcars session status`           | `lcars-session-updates` skill                                                          |
| `get_work_owner`        | `lcars work owner <reference>`   | [Issue-owner query](../libs/work/README.md#issue-owner-query)                          |

- A command that exits nonzero returns `isError` with the command's message.
  The command's help text is left out.
- `get_work_owner` with incomplete evidence is an error that still carries the
  answer. Incomplete means unknown, never free.
- File paths must be absolute. The server's working directory is not the
  session's: OpenCode and Antigravity can serve many sessions from one process.
- `publish_blob` works only in a job provisioned with an rclone configuration.
  It takes no path to one: such a file can name commands for rclone to run, so
  approving an upload would approve those too. Elsewhere, pass `--rclone-config`
  to the CLI.
- Input the command could not tell from a flag is refused before it runs.
- Read-only tools carry `readOnlyHint`. No tool approves itself; each harness
  applies its own permission policy.
- Work creation, cancellation, redispatch and replies stay in the CLI. They
  need authorization in the request, and a standing tool would invite use
  without it.

Starting the server or listing its tools reads nothing, contacts nothing and
writes nothing. A harness that starts it to check health causes no side effect.

## 2. Whose session a call belongs to

A shell command reads its session ID from an environment variable the harness
sets for that command. A server cannot do the same. It outlives a session, can
serve several, and inherits the variables of whatever launched the harness: an
OpenCode started from a Claude Code shell hands its servers that Claude
session's ID. So the server takes the ID only from the harness named on its
command line, for every call:

| Harness     | Source of the calling session's ID                                                              | Verified on 2026-12-25 |
| ----------- | ----------------------------------------------------------------------------------------------- | ---------------------- |
| Claude Code | `sessions/<parent pid>.json` in its config directory, else `CLAUDE_CODE_SESSION_ID` from launch | Claude Code 2.1.358    |
| Codex       | `_meta.threadId` on the call                                                                    | Codex 0.180.0          |
| OpenCode    | `_meta["ai.opencode/sessionID"]` on the call                                                    | OpenCode 2.6.7         |
| Antigravity | `_meta["antigravity.google/conversation_id"]` on the call                                       | Antigravity CLI 1.6.4  |
| Pi          | `PI_SESSION_ID`, set by the LCARS Pi extension when it registers the server for a session       | Pi 1.11.0              |

Claude Code sends no session ID with a call, and keeps the server running
through `/clear`, which starts a new session. The launch variable then names
the ended session, while Claude Code's own per-process record names the new
one. That record is undocumented. If it is missing, the launch ID is used; if
that ID has ended, LCARS refuses the watch or pointer because the session is
not live on the host.

A call whose harness supplied no valid ID fails and names the missing source.
It never falls back to another harness's variable or to `LCARS_SESSION_ID`,
which stays an override for a person at a shell.

Inside a dispatched run (`LCARS_RUN_ID` and `LCARS_RUN_TOKEN`), watches and
artifact pointers belong to the run's Work, as they do for the CLI.

### Capability gaps

- **Ovis panel in OpenCode and Antigravity.** The CLI opens a published
  artifact beside its own terminal ([Artifacts §5.4](artifacts.md)). One
  OpenCode or Antigravity server process can serve sessions in several
  terminals, so its `HC_TERMINAL_ID` may be another session's. The server
  ignores it there, and publishing opens no panel. The CLI still does.
- **Remote transport.** The server is stdio only. All five harnesses start
  stdio servers, and the workstation path depends on a socket only a local
  process of the same user can reach. A cloud session holds neither that
  socket nor a run token, and [Artifacts §4.2](artifacts.md#42-work-api-routes-and-per-caller-authorization)
  defines no route that would let one act as a session.
