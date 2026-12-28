---
name: lcars
description: Situational Agent LCARS control-plane reference for how dispatch, reconciliation, telemetry, and auto-merge work today. Use when changing orchestrator, reconciliation, provider telemetry, or auto-merge machinery, or when asked how the fleet control plane works. Do not load it for ordinary dispatched work; the shared agent-protocol is complete.
---

# LCARS Control Plane

How the fleet's dispatch, reconciliation, telemetry and auto-merge work today.
Use it to change that machinery or to explain it. It is not a dispatch document
or a `protocol-note`, and a dispatched agent acts on none of it.

| Need                                                                      | Read                                                                             |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| A summary: admission, auto-merge, the vocabulary the Console depends on   | [references/lcars-protocol.md](references/lcars-protocol.md)                     |
| Exact webhook, mode, lease, outbox, telemetry and session-resume behavior | [references/lcars-protocol-reference.md](references/lcars-protocol-reference.md) |

Related skills:

- [agent-protocol](../agent-protocol/SKILL.md): how a fleet worker behaves.
- [lcars-usage](../lcars-usage/SKILL.md): operating LCARS, including why one
  pull request is not merging.
- [agent-lcars-dev](../agent-lcars-dev/SKILL.md): worktrees, checks and limits
  for changing this repository.
