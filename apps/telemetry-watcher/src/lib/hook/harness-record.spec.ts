import { HARNESS_INTEGRATION, HARNESS_LIFECYCLE } from '@agent-lcars/telemetry';
import { describe, expect, it } from 'vitest';

import { HOOK_EVENT_KINDS, HOOK_RUNTIMES } from './hook-payload';
import {
  INTEGRATION_TARGETS,
  opencodePluginPath,
  resolveTarget,
} from './integration';
import { OPENCODE_TELEMETRY_PLUGIN } from './opencode-plugin-source';
import { PI_EXTENSION } from './pi-extension-source';

const settingsRuntimes = ['claude', 'codex', 'agy'] as const;

describe('harness capability record matches the hook client', () => {
  it('covers the runtimes the client accepts', () => {
    expect([...HOOK_RUNTIMES].sort()).toEqual(
      Object.keys(HARNESS_LIFECYCLE).sort(),
    );
  });

  it.each(settingsRuntimes)('describes the installed %s hooks', (runtime) => {
    const { settingsFile, stubFile, configDirEnv, defaultConfigDir } =
      HARNESS_INTEGRATION[runtime];
    expect(INTEGRATION_TARGETS[runtime]).toEqual({
      configDirEnv,
      defaultConfigDir,
      settingsFile,
      stubFile,
      entries: HARNESS_LIFECYCLE[runtime].events.map(
        ({ native, async, timeout }) => ({
          event: native,
          ...(async && { async }),
          ...(timeout !== undefined && { timeout }),
        }),
      ),
    });
    expect(resolveTarget(runtime, '/home/x', {}).settingsPath).toBe(
      `/home/x/${defaultConfigDir}/${settingsFile}`,
    );
  });

  it('describes the installed OpenCode plugin and Pi extension', () => {
    const { defaultConfigDir, entryFile } = HARNESS_INTEGRATION.opencode;
    expect(opencodePluginPath('/home/x', {})).toBe(
      `/home/x/${defaultConfigDir}/${entryFile}`,
    );
    for (const { native } of HARNESS_LIFECYCLE.opencode.events) {
      expect(OPENCODE_TELEMETRY_PLUGIN).toContain(`case '${native}':`);
    }
    for (const { native, reportedAs } of HARNESS_LIFECYCLE.pi.events) {
      expect(PI_EXTENSION).toContain(`pi.on('${native}'`);
      expect(PI_EXTENSION).toContain(`submit('${reportedAs}'`);
    }
  });

  it.each(HOOK_RUNTIMES)('maps %s events to the same kinds', (runtime) => {
    for (const event of HARNESS_LIFECYCLE[runtime].events) {
      if (event.subagent) continue;
      expect(HOOK_EVENT_KINDS[event.reportedAs]).toBe(event.kind);
    }
  });
});
