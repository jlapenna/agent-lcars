import { HARNESS_INTEGRATION, HARNESS_LIFECYCLE } from '@agent-lcars/telemetry';
import { describe, expect, it } from 'vitest';

import { opencodePluginPath } from './integration';
import { OPENCODE_TELEMETRY_PLUGIN } from './opencode-plugin-source';
import { PI_EXTENSION } from './pi-extension-source';

describe('harness capability record matches the code each harness loads', () => {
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
});
