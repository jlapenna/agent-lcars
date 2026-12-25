import { describe, expect, it } from 'vitest';

import { isRunnerDriveArmed } from './runner-drive';

describe('isRunnerDriveArmed', () => {
  it('arms one harness, and only for the exact value true', () => {
    const env = {
      AGENT_LCARS_RUNNER_DRIVE_CLAUDE_ARMED: 'true',
      AGENT_LCARS_RUNNER_DRIVE_CODEX_ARMED: '1',
      AGENT_LCARS_RUNNER_DRIVE_GOOSE_ARMED: 'true',
    };
    expect(isRunnerDriveArmed('claude', env)).toBe(true);
    expect(isRunnerDriveArmed('codex', env)).toBe(false);
    expect(isRunnerDriveArmed('pi', env)).toBe(false);
    // Not a dispatch pipeline: it has no driver.
    expect(isRunnerDriveArmed('goose', env)).toBe(false);
  });
});
