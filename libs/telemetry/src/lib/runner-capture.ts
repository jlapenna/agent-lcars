import { isClaudeSubagentSessionId } from './reducer';
import { SessionAgent } from './types';

/**
 * One filesystem root a `runner finalize` pass discovers transcripts under,
 * plus which agent's format they're in and which project dirs within the
 * root are in scope. Canonical home for this shape (#645), imported by
 * `apps/telemetry-watcher`'s `discover.ts` and `finalize.ts`. See
 * {@link runnerWatchRoots} below for the one runner-mode watch-root *list*.
 */
export interface WatchRootConfig {
  /** Directory containing one subdirectory per project (Claude Code's own
   * `~/.claude/projects/<cwd-slug>/` convention), or, when {@link recursive}
   * is set, a root walked in full (Codex's `~/.codex/sessions/<yyyy>/<mm>/
   * <dd>/` convention). */
  path: string;
  /** Which registered transcript adapter (by `agent` name, resolved via
   * `getTranscriptAdapter` — see `transcript-adapter.ts`) reduces files
   * discovered under this root. */
  adapter: SessionAgent;
  /** `*`-wildcard glob patterns matched against this root's project-dir
   * basenames. Omitted means unfiltered — every project dir under `path` is
   * in scope — which is only appropriate for a root with no privacy-scoping
   * concern of its own (e.g. a runner container's single-purpose, single
   * checkout — see {@link runnerWatchRoots}'s doc comment). */
  projectDirAllowlist?: string[];
  /** Descend recursively below `path`. Codex stores rollouts under
   * `sessions/YYYY/MM/DD/`, unlike Claude Code's one project-dir level. */
  recursive?: boolean;
}

/**
 * Agents a runner-mode telemetry pass (`runnerWatchRoots`, below) actually
 * has a capture root and registered `TranscriptAdapter` for. OpenCode's root
 * is populated by the watcher's bounded `opencode export` materializer; the
 * CLI's supported export contract keeps this package independent from the
 * SQLite schema behind OpenCode's global session store.
 */
export const RUNNER_CAPTURE_AGENTS: readonly SessionAgent[] = [
  'claude-code',
  'codex',
  'opencode',
  'antigravity',
  'pi',
  'goose',
];

/**
 * The single definition of the watch-root list a runner-mode telemetry pass
 * discovers transcripts under — every agent this repo has a working
 * transcript adapter for (see {@link RUNNER_CAPTURE_AGENTS}), unconditionally.
 * A dispatch workflow only ever runs one of them, and the other roots simply
 * discovers nothing; that's cheaper and far less error-prone than having
 * each workflow declare which agent it is.
 *
 * `finalizeSidecar` (`apps/telemetry-watcher/src/lib/finalize.ts`) calls this
 * instead of hand-copying the root list. Extending runner-mode capture to a
 * new agent means adding one entry here (plus a `TranscriptAdapter`, see
 * `transcript-adapter.ts`).
 *
 * A runner container has no privacy-scoping concept the way a workstation
 * does (host hook clients scope by repository allowlist instead): it is
 * single-purpose and destroyed after one job, so the `*` wildcard
 * allowlist below is a no-op here, not a scoping gap.
 */
export function runnerWatchRoots(config: {
  claudeProjectsDir: string;
  codexSessionsDir: string;
  opencodeExportsDir: string;
  piAgentDir?: string;
  antigravityBrainDir?: string;
  gooseTranscriptsDir?: string;
}): WatchRootConfig[] {
  // A recipe can start other harnesses (skill evals start hundreds of short
  // ones); those are the recipe's working data, not the run's sessions.
  if (config.gooseTranscriptsDir)
    return [
      {
        path: config.gooseTranscriptsDir,
        adapter: 'goose',
        projectDirAllowlist: ['sessions'],
      },
    ];
  return [
    {
      path: config.claudeProjectsDir,
      adapter: 'claude-code',
      projectDirAllowlist: ['*'],
    },
    {
      path: config.codexSessionsDir,
      adapter: 'codex',
      // Codex writes `~/.codex/sessions/<yyyy>/<mm>/<dd>/<uuid>.jsonl`, so
      // unlike Claude's flat project dirs this root must be walked.
      recursive: true,
    },
    {
      path: config.opencodeExportsDir,
      adapter: 'opencode',
      projectDirAllowlist: ['sessions'],
    },
    ...(config.piAgentDir
      ? [
          {
            path: config.piAgentDir,
            adapter: 'pi' as const,
            projectDirAllowlist: ['sessions'],
          },
        ]
      : []),
    ...(config.antigravityBrainDir
      ? [
          {
            path: config.antigravityBrainDir,
            adapter: 'antigravity' as const,
            recursive: true,
          },
        ]
      : []),
  ];
}

/**
 * Builds the GCS object path a finalized transcript archives to:
 * `runs/<runId>/<adapter>/<sessionId>.jsonl` — a function of the adapter
 * that actually captured the session, never a hardcoded literal. Before
 * #645, `finalize.ts` hardcoded the `claude-code/` path segment
 * unconditionally, so every Codex run's transcript archived under the wrong
 * per-agent prefix despite `discoverAcrossRoots` already knowing (via each
 * discovered file's `root.adapter`) which agent actually produced it.
 */
export function transcriptObjectPath(options: {
  runId: string | undefined;
  adapter: SessionAgent;
  sessionId: string;
}): string {
  const prefix =
    options.adapter === 'claude-code' &&
    isClaudeSubagentSessionId(options.sessionId)
      ? 'claude-code/subagents'
      : options.adapter;
  return `runs/${options.runId ?? 'unknown'}/${prefix}/${options.sessionId}.jsonl`;
}

/** Where a runner session's companion files go, beside its main file. */
export function transcriptFolderPath(options: {
  runId: string | undefined;
  adapter: SessionAgent;
  sessionId: string;
}): string {
  return `runs/${options.runId ?? 'unknown'}/${options.adapter}/${options.sessionId}/`;
}

/** The resumable sibling of {@link transcriptObjectPath}. A distinct
 *  extension, so the `*.jsonl` transcript discovery never picks it up as a
 *  session of its own. */
export function resumeObjectPath(options: {
  runId: string | undefined;
  adapter: SessionAgent;
  sessionId: string;
}): string {
  return `runs/${options.runId ?? 'unknown'}/${options.adapter}/${options.sessionId}.export.json`;
}

/**
 * Claude Code's own project-directory encoding for an absolute checkout
 * path: every character other than `[A-Za-z0-9]` becomes `-`, one-for-one
 * (a run of two non-alphanumeric characters — e.g. `/.` — becomes two
 * dashes, not one; nothing is collapsed). Verified empirically, not
 * assumed: `CLAUDE_CONFIG_DIR=<tmp> claude -p ... --dangerously-skip-
 * permissions` run from a scratch cwd containing `.`, `_`, and `+`
 * (`repo.name_x+y`) produced `<tmp>/projects/` entries with those
 * characters, and only those, turned into `-` (`repo-name-x-y`); cross-
 * checked against this machine's real `~/.claude/projects/` entries for a
 * `.`-containing cwd (`/home/jlapenna/.openclaw` → `
 * -home-jlapenna--openclaw` — the double dash is `/` then `.`, each its own
 * dash, proving no collapsing) and for the Claude binary's own bundled
 * `k(t)` cache-directory-naming helper (`apps/telemetry-watcher` runner
 * image ships Claude Code; `t.replace(/[^a-zA-Z0-9]/g,"-")`, found via
 * `strings` on the installed CLI binary), which uses the identical rule
 * for a sibling cwd-derived directory name. (`-` itself is `[^a-zA-Z0-9]`
 * too, so replacing it with `-` is a no-op either way `-` is or isn't in
 * the allowed set.)
 *
 * This has to name the exact directory a `claude --resume` will look in,
 * so it reproduces Claude Code's real encoding rather than a looser
 * slash-only glob.
 *
 * Inverted by `resume-transcript.ts` (sub-project 6): given a checkout
 * directory, this names the subdirectory under `~/.claude/projects/` a
 * resumed session's transcript must be written to before Claude Code can
 * `--resume` it.
 */
export function claudeProjectSlugFor(absoluteCwd: string): string {
  return absoluteCwd.replace(/[^a-zA-Z0-9]/g, '-');
}
