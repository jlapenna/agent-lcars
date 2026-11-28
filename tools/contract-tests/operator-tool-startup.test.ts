import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

// Operator tools are plain repository scripts: no Nx project builds, typechecks
// or lints `tools/`, so nothing else notices when one cannot even start. Run the
// documented invocation and require the tool's own usage error — the first
// boundary past a complete module graph. #3696: a `tsx` run loads workspace
// sources as CommonJS (nothing from the repo root down declares
// `"type": "module"`), where Node exposes only the names it can detect
// statically, so a name reaching a barrel through `export *` alone is absent and
// the tool died at import before reading a single argument.
const OPERATOR_TOOLS = [
  {
    script: 'tools/backfill-session-spend.mts',
    usage: 'Usage: pnpm exec tsx tools/backfill-session-spend.mts',
  },
  {
    script: 'tools/migrate-run-issue-snapshots.mts',
    usage: 'Usage: pnpm exec tsx tools/migrate-run-issue-snapshots.mts',
  },
];

const execFileAsync = promisify(execFile);

/** What a run reports, whether the tool exited non-zero (the expected case) or
 * the spawn itself failed. `execFile` puts the exit code in `code` as a number and
 * a failed spawn's `ENOENT` there as a string; `signal` is set only when the
 * timeout killed a live child. */
type ToolRun = {
  status?: number | null;
  code?: string | number;
  signal?: string | null;
  stderr?: string;
};

describe('operator tools start under the documented invocation', () => {
  // This lane's config sets no `testTimeout`, so without the budget here each
  // spawn would get Vitest's 5s default — the zero-headroom load spike that made
  // the workspace's base config raise it to 15s. The spawn deadline stays below
  // the test deadline, so a hung tool is reported by the assertion rather than
  // leaving a blocked worker behind. Async on purpose: a synchronous spawn keeps
  // the worker blocked no matter what Vitest declares for the test.
  const SPAWN_TIMEOUT_MS = 20_000;
  const TEST_TIMEOUT_MS = 30_000;

  it.each(OPERATOR_TOOLS)(
    '$script reports its usage error instead of failing to import',
    { timeout: TEST_TIMEOUT_MS },
    async ({ script, usage }) => {
      // No arguments: both tools reject a missing `--project`/`--database` before
      // touching Firestore, so this stays hermetic — no credential, no emulator.
      const result: ToolRun = await execFileAsync(
        'pnpm',
        ['exec', 'tsx', script],
        { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS },
      )
        .then(({ stderr }) => ({ status: 0, stderr }))
        .catch((error: unknown) => error as ToolRun);

      expect({
        spawnFailed: typeof result.code === 'string',
        timedOut: result.signal != null,
      }).toEqual({ spawnFailed: false, timedOut: false });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(usage);
      // The #3696 signature, kept explicit so a regression names itself.
      expect(result.stderr).not.toContain('does not provide an export named');
    },
  );
});
