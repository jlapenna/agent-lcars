# Transcript search

Search the text of every archived agent session: messages, commands and all of
their output. It answers two kinds of question: "which sessions hit this error?"
and "where did we decide this?".

The [session archive](../apps/telemetry-watcher/README.md#session-archive) in
Cloud Storage keeps the original files. The search index in BigQuery is built
from them, holds only text, and can be rebuilt at any time.

## What is indexed

Each archived transcript is split into passages by the same parser that draws
the session page (`libs/telemetry`). A passage is one message, one command or
one command's output:

| Column     | Meaning                                                                 |
| ---------- | ----------------------------------------------------------------------- |
| `session`  | The session's ID; a subagent's passages carry its parent's              |
| `file`     | The archived file the passage came from                                 |
| `revision` | Which reading of the file the passage belongs to ([below](#keeping-up)) |
| `position` | The passage's place in the file                                         |
| `part`     | 0, or the piece of a long passage                                       |
| `time`     | When it happened, or the file's last activity when the line has no time |
| `agent`    | The agent, as in the archive's path                                     |
| `place`    | The host, or the run                                                    |
| `subagent` | Whether a subagent produced it                                          |
| `kind`     | `user`, `assistant`, `call`, `output`, `error` or `injected`            |
| `tool`     | The tool's name, on a call and on its output                            |
| `call`     | The ID that joins an output to its call                                 |
| `text`     | The text                                                                |

- **Nothing is cut.** Text over 6,000 characters is stored as several parts that
  overlap by 200, so a match near a boundary is still found.
- **Encoded data is not text.** A run of 400 or more base64 characters, such as
  a screenshot, becomes `[binary data]`. It was almost half of all output.
- **`injected`** is what the harness adds as a user message, such as
  instructions, skills and summaries of earlier context. It is stored, and
  searched only when asked for, because it repeats in many sessions.
- **`error`** is the output of a call that failed, including any command that
  exited with a status other than 0. Codex records no flag, so its failures are
  read from the output: `Script failed`, or a command's `exit_code`.
- **Files read:** transcripts, subagents' transcripts, and the outputs Claude
  Code stores as text files under `tool-results/`. Databases, images and the
  `trace.jsonl` and `model-calls` logs are not.

The archive has already removed known secrets. That is best effort, so treat
passages as private.

## Keeping up

1. Cloud Storage announces each file stored in the archive, and each deleted, on
   the `session-archive-files` Pub/Sub topic.
2. A push subscription delivers it to
   `POST /api/control-plane/transcript-index`, signed by the
   `transcript-index-push` service account. Any other caller gets 401.
3. The Console reads the file and appends its new passages, or deletes the
   passages of a file that is gone.

A busy session is uploaded again many times, each time whole. For each file the
Console remembers how many passages it stored and a digest of them
(`transcriptIndexFiles` in the `dispatch-controller` database). When the file
still begins with the same passages, only the later ones are appended. When it
does not, for example because a newly known secret was removed, the whole file is
stored as a new revision and the old revision is deleted.

Before writing, the Console records the IDs of the BigQuery jobs it is about to
run, and clears them when every row is in place. A delivery that finds them stops
and erases those jobs, stores the file again and deletes everything the
unfinished attempt left. Deleting a file's passages is an attempt as well. An
attempt has 15 minutes, and may not start a write in the last five. Until it
ends or that time is over, other deliveries for the file get 429.

BigQuery would keep the text of each insert in its job history for 180 days, so
the Console erases every such job as soon as it ends.

One instance reads one file at a time and answers 429 to the rest, which Pub/Sub
delivers again with backoff for up to seven days. A delivery for a file that has
since been replaced is acknowledged without work. Repeated deliveries never show
a passage twice: search keeps one row for each `file`, `revision`, `position` and
`part`.

## Expiry and deletion

- A passage expires 90 days after it was written. The transcript is kept until
  90 days after the session's last activity, so a passage never outlives it. In
  a session active for longer than that, the oldest passages leave search first.
- When a file is deleted, by `lcars session delete` or otherwise, its passages
  are deleted too. Search leaves out
  a session from the moment its entry is marked as deleted.

## Ranking

A search returns sessions, best first, each with its best passages.

1. Common words are dropped. Other words match with simple endings (`-s`, `-ed`,
   `-ing`). Text in double quotes must appear as written, apart from case, and
   in one passage when there are several.
2. Passages are scored with BM25. Your messages count 1.3, agent replies 1.2,
   errors 1 and other commands and output 0.5.
3. The same text in several sessions counts less in each. Commands that search
   or show sessions are left out with everything they printed, because that text
   belongs to other sessions.
4. A session scores on its three best passages, halving each time, and then by
   how many of the words it covers.

`tools/transcript-search-eval.mjs` scores ranking changes against known answers: the
session that opened a pull request is the right answer to a question about it.
Run it before and after a change to ranking. Its questions and transcripts are
private, so only the tool is in this repository.

Words alone miss a decision that was put differently. An agent closes most of
that gap by trying several wordings, so `lcars session search` comes with that
advice. Add search by meaning if agents start to miss answers.

## Using it

- **Console:** Find on `/sessions` also searches the transcripts, with the
  page's repository, agent, source and window (a day at least). Up to ten
  sessions show in an **In transcripts** panel above the archive, which loads
  without waiting for it. The page reuses what the index answered for ten
  minutes, but checks for deleted sessions every time.
- **CLI:** `lcars session search <words>`, with the filters of
  `lcars session list` and `--kind`, `--tool`, `--limit` and `--json`. See the
  [CLI's README](../apps/telemetry-watcher/README.md#searching).
- **API:** [`GET /views/transcript-search`](console-api.md#views).
- **Analysis:** the `transcripts.passages` table can be queried directly by a
  project owner, for example to count failures by tool.

All of them need a Console admin.

## Cost and limits

A search reads the text of the days it covers. Measured on 2027-01-01 with
20 GB, about 90 days: 2 to 3 seconds and about $0.12. The first TiB each month is
free. One search may read at most 60 GB. The default window is 30 days.

## Watching it

Each delivery logs its outcome, passage count and duration, never text, names of
files or queries. An alert fires when the oldest undelivered file has waited two
hours.
