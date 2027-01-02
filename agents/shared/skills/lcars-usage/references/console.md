# Read the Console and handle the Inbox

Every Console page has an HTTP path under `/api/work/v1`, so read that instead
of opening a browser. The
[Console API](https://github.com/jlapenna/agent-lcars/blob/main/docs/console-api.md)
owns paths, filters, request bodies and errors.

It works from an interactive session on the maintainer's hosts and from an
[administrative job](https://github.com/jlapenna/agent-lcars/blob/main/docs/repository-jobs.md#administrative-jobs)
with its run token. Other dispatched workers and GitHub Actions are refused.

```bash
token=$(gcloud auth print-identity-token \
  --impersonate-service-account=work-reader@agent-lcars.iam.gserviceaccount.com \
  --audiences=agent-lcars-work --include-email)
api=https://lcars.jlapenna.net/api/work/v1
curl -sS -H "Authorization: Bearer $token" "$api/views"  # every page and its path
curl -sS -H "Authorization: Bearer $token" "$api/inbox"  # decisions waiting now
```

## Read

- Check `warnings`, and `complete` on the Inbox list, before you call something
  empty. A 503 means unknown, not gone.
- `/inbox` lists decisions; `?reason=all` adds finished reports.
- Pages include transcripts and spend. Do not copy them into issues, pull
  requests or other services.

## Answer, snooze or resolve

These act on the maintainer's own Inbox, and an answer starts a run. Make one
only when your user asked for it, and never choose the answer for them.

1. Read `GET /inbox/item?item=<key>`, with the key percent-encoded.
2. Use only what its `actions` offers.
3. Send back its `runId` with an answer, or its `signature` with a snooze or
   resolve.
4. After a 409 the item has changed: read it again instead of retrying.

If the task needs a signed-in browser, use the
[saved-session workflow](https://github.com/jlapenna/agent-lcars/blob/main/.agents/skills/verifying-console-session/SKILL.md)
and keep the session state private.

## Session transcripts

- `lcars session list` finds sessions by host, agent, repository or age, and says
  whether each transcript is available, expired or deleted.
- `lcars session search <words>` searches the messages, commands and output of
  all archived sessions, for questions such as "where did we decide this?" or
  "has this error happened before?". It matches words, not meaning, so try
  several wordings. Put an exact phrase in double quotes inside the argument;
  `--kind error` and `--tool <name>` narrow it.
- `lcars session show <id>` prints an archived transcript. `--output <directory>`
  saves all of the session's files. Treat them as private.
- `lcars session delete <id>` deletes them for good. Run it only when the user
  asks for that session's deletion.
