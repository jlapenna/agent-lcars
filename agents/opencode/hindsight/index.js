import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function isHindsightEnabled() {
  if (
    process.env.HINDSIGHT_DISABLED === 'true' ||
    process.env.HINDSIGHT_DISABLED === '1'
  ) {
    return false;
  }
  const configPath =
    process.env.HINDSIGHT_CONFIG ||
    join(homedir(), '.hindsight', 'coding-agent.json');
  if (!existsSync(configPath)) return false;
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    return !cfg.disabled;
  } catch {
    return false;
  }
}

export default {
  id: 'hindsight-coding-agents',
  async setup(ctx) {
    if (!isHindsightEnabled()) return undefined;
    const candidates = [
      join(homedir(), '.hindsight', 'coding-agents', 'index.js'),
      '/home/runner/.hindsight/coding-agents/index.js',
    ];
    const entry = candidates.find((p) => existsSync(p));
    if (!entry) return undefined;
    // eslint-disable-next-line no-restricted-syntax -- runtime-conditional load from ~/.hindsight when enabled; absent in disabled environments.
    const mod = await import(pathToFileURL(entry).href);
    const plugin = mod.default ?? mod.HindsightOpencode2Plugin;
    return typeof plugin?.setup === 'function' ? plugin.setup(ctx) : undefined;
  },
};
