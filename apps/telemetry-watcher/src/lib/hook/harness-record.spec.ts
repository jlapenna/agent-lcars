import { HARNESS_INTEGRATION, HARNESS_LIFECYCLE } from '@agent-lcars/telemetry';
import { describe, expect, it } from 'vitest';

import { opencodePluginPath } from './integration';
import { OPENCLAW_PLUGIN_FILES } from './openclaw-plugin-source';
import { OPENCODE_TELEMETRY_PLUGIN } from './opencode-plugin-source';
import { PI_EXTENSION } from './pi-extension-source';

describe('harness capability record matches the code each harness loads', () => {
  it('describes the installed OpenCode and OpenClaw plugins and Pi extension', () => {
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
    const openclaw = OPENCLAW_PLUGIN_FILES['index.js'];
    for (const { native, reportedAs } of HARNESS_LIFECYCLE.openclaw.events) {
      expect(openclaw).toContain(`api.on('${native}'`);
      expect(openclaw).toContain(`submit('${reportedAs}'`);
    }
  });
});
