# Tune or troubleshoot a watch

`lcars watch <url>` with no options is right for most waits. Use this page when
only one result matters, when a watch wakes you too often, or when it was
refused. `lcars watch --help` lists every source, kind and outcome.

## Wait for one result

A selector is a kind, or a kind narrowed to one outcome. `--kinds` chooses what
wakes you; `--until` chooses what ends the watch and must be covered by
`--kinds`.

```bash
# The next submitted review, whatever it says
lcars watch 'github:pr:example-org/widget#71' --kinds review --until review

# Wake on a failure; end when the checks pass
lcars watch 'github:pr:example-org/widget#71' \
  --kinds checks-finished --until checks-finished:passed

# Only the merge
lcars watch 'github:pr:example-org/widget#71' --kinds merged
```

`--kinds all` delivers everything. A key can also be a quoted URI such as
`'lcars://github/pr/example-org/widget%2371?kinds=review,merged&until=merged'`,
with `#` written as `%23` and each option given once.

**To change a watch, replace it.** Different filters make a second watch on the
same object and the first keeps firing. Register the new one, then run
`lcars unwatch <old id>`.

## Stop hearing yourself

- `--exclude-self` skips what LCARS can attribute to this exact session. Post
  comments with `lcars comment <key-or-url> --body-file <path>` so they are
  attributed. Another person or agent on the same account still reaches you.
- `--exclude-actors me` skips everything the `gh` login does. It covers all
  your `gh` actions, but also anything the person does under that login, such
  as a comment asking for another change.

An event that ends the watch always arrives, so a wait for your own merge still
ends.

## Timing

`--deliver idle` holds notices until your prompt is free. By default Claude
Code and Codex can also receive one between tool calls. Delivery always waits
while a dialog is open.

## Pull requests outside the LCARS App

The host follows these through its own `gh` login. Only `review`, `comment`,
`merged`, `closed`, `reopened`, `checks-finished`, `conflict` and `ready-to-merge` work;
other kinds are refused. Issues and Actions runs need App coverage.

The first snapshot can report checks that had already finished and end a
one-shot wait. When you wait for a rerun, first confirm on GitHub that the new
attempt is queued or running, and afterwards that the notice matches it.

## When a watch is refused

`watch not confirmed (<reason>)` names the cause, and no watch exists. The
[reason table](https://github.com/jlapenna/agent-lcars/blob/main/docs/event-subscriptions.md#refused-pull-request-watches)
explains each. A missing delivery agent, or a session that is not live on this
host, also refuses. A refusal is not a result: tell your user and use the
repository's documented watcher.
