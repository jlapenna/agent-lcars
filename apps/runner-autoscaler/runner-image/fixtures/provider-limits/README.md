# Recorded provider stops

What each harness prints when its provider refuses a run, on both paths of a
round. `direct-runner.test.sh` checks that both give the same outcome and the
same provider hold.

The archives of real runs keep the refusal but not the protocol, so each refusal
was replayed from a localhost server into the real CLI and its output captured
on 2026-12-26.

| Files                                             | Refused run                              | CLI                 | Recorded stop                          |
| ------------------------------------------------- | ---------------------------------------- | ------------------- | -------------------------------------- |
| `claude-print.stdout`, `claude-stream-json.jsonl` | `supersprinklesracing/sprinkles#7194/r4` | Claude Code 2.1.358 | Quota, resets at epoch 1797724800      |
| `codex-exec.jsonl`, `codex-app-server.jsonl`      | `jlapenna/homelab#4285/r9`               | Codex 0.180.0       | Quota, resets at epoch 1796887642      |
| `agy-print.stderr`, `agy-acp.jsonl`               | `supersprinklesracing/sprinkles#7036/r2` | agy 1.6.4           | Quota, resets in 63h48m12s             |
| `opencode-run.stderr`, `litellm-backend-failures` | `work:01MA9DSHW4WDMTF0E3JJPRBDSH/r1`     | OpenCode 2.6.7      | Homelab model unreachable, no reset    |
| `pi-print.stderr`, `pi-rpc.jsonl`                 | None yet; the OpenCode refusal above     | Pi 1.11.0           | Same model, `litellm-backend-failures` |

- The driver files keep only the records that end the turn.
- Claude's and Codex's messages match the archived ones exactly. agy was
  replayed with an API key instead of its account login, and this release words
  the error differently from the archived run; the quota text and reset are the
  same.
- OpenCode and Pi use the homelab model, which has no quota. The runner's proxy
  records the outage in `litellm-backend-failures`, and only that record
  classifies the stop. OpenCode's driver speaks HTTP, so it has no output file.
  With the real CLIs each path made the same number of attempts and exited 1:
  12 for OpenCode, 4 for Pi.
