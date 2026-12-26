# Recorded provider limits

What each harness prints when its account is out of quota, on both paths of a
round. `direct-runner.test.sh` checks that both give the same outcome and the
same provider hold.

The archives of real runs keep the refusal but not the protocol, so each refusal
was replayed from a localhost server into the real CLI and its output captured
on 2026-12-26. The message matches the archived one exactly.

| Files                                             | Refused run                              | CLI                 | Recorded reset (epoch) |
| ------------------------------------------------- | ---------------------------------------- | ------------------- | ---------------------- |
| `claude-print.stdout`, `claude-stream-json.jsonl` | `supersprinklesracing/sprinkles#7194/r4` | Claude Code 2.1.358 | 1797724800             |
| `codex-exec.jsonl`, `codex-app-server.jsonl`      | `jlapenna/homelab#4285/r9`               | Codex 0.180.0       | 1796887642             |

The driver files keep only the records that end the turn.
