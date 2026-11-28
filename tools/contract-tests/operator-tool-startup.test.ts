import { spawnSync } from 'node:child_process';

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

describe('operator tools start under the documented invocation', () => {
  it.each(OPERATOR_TOOLS)(
    '$script reports its usage error instead of failing to import',
    ({ script, usage }) => {
      // No arguments: both tools reject a missing `--project`/`--database` before
      // touching Firestore, so this stays hermetic — no credential, no emulator.
      const result = spawnSync('pnpm', ['exec', 'tsx', script], {
        encoding: 'utf8',
        timeout: 60_000,
      });

      expect({
        spawnError: Boolean(result.error),
        timedOut: result.signal !== null,
      }).toEqual({ spawnError: false, timedOut: false });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(usage);
      // The #3696 signature, kept explicit so a regression names itself.
      expect(result.stderr).not.toContain('does not provide an export named');
    },
  );
});
