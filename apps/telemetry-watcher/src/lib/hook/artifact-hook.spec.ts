import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  evaluateArtifactHook,
  extractDeliveredLocalPaths,
  scheduleDeliveredArtifactPublish,
} from './artifact-hook';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'lcars-art-hook-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('artifact-hook (Tier B MCP capture & Stop delivered-artifact auto-publish)', () => {
  it('fast-path exits on Write/Bash/exec without calling privacy gate (no heuristic PostToolUse nudges)', async () => {
    const isAllowedCwd = vi.fn(() => true);
    for (const toolName of ['Bash', 'Write', 'exec', 'apply_patch']) {
      const res = await evaluateArtifactHook(
        JSON.stringify({
          hook_event_name: 'PostToolUse',
          session_id: 's1',
          cwd: '/repo',
          tool_name: toolName,
          tool_input: { file_path: '/tmp/foo.png', command: 'ls' },
        }),
        { env: {}, isAllowedCwd },
      );
      expect(res).toEqual({});
    }
    expect(isAllowedCwd).not.toHaveBeenCalled();
  });

  it('spawns deduplicated detached Tier B register for Outline MCP create_document', async () => {
    const home = makeTempDir();
    const spawned: string[][] = [];
    const docId = '11111111-2222-3333-4444-555555555555';
    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 's1',
      cwd: '/home/jlapenna/p/agent-lcars',
      tool_name: 'mcp__outline__create_document',
      tool_response: {
        id: docId,
        title: 'Review Report',
        url: `https://outline.lan.jlapenna.net/doc/review-report-${docId}`,
      },
    });

    const first = await evaluateArtifactHook(payload, {
      env: {},
      homeDir: home,
      isAllowedCwd: () => true,
      spawnDetachedRegister: (args) => spawned.push([...args]),
    });
    expect(first.tier).toBe('B');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toContain('hook-passive');
    expect(first.additionalContext).toContain(`outline:doc:${docId}`);

    const second = await evaluateArtifactHook(payload, {
      env: {},
      homeDir: home,
      isAllowedCwd: () => true,
      spawnDetachedRegister: (args) => spawned.push([...args]),
    });
    expect(second).toEqual({});
    expect(spawned).toHaveLength(1);
  });

  it('extracts sandbox:/mnt/data, file:///tmp, and markdown local links from assistant messages', () => {
    const paths = extractDeliveredLocalPaths(
      [
        '![Exploded](sandbox:/mnt/data/deck-elecrow-attachment.png)',
        '[STEP](sandbox:/mnt/data/deck-elecrow-open.step)',
        '[Plan](/mnt/data/worldtour-plan.md)',
        'See file:///tmp/report.html.',
        'Ignore https://outline.lan.jlapenna.net/doc/abc and /etc/passwd.',
      ].join('\n'),
    );
    expect(paths).toEqual([
      '/mnt/data/deck-elecrow-attachment.png',
      '/mnt/data/deck-elecrow-open.step',
      '/tmp/report.html',
      '/mnt/data/worldtour-plan.md',
    ]);
  });

  it('auto-publishes delivered local files on Stop once per (session, path, fingerprint) and skips runners', () => {
    const home = makeTempDir();
    const outDir = makeTempDir('lcars-delivered-');
    const pngFile = path.join(outDir, 'plot.png');
    const csvFile = path.join(outDir, 'results.csv');
    fs.writeFileSync(pngFile, 'PNGDATA');
    fs.writeFileSync(csvFile, 'a,b\n1,2\n');

    const spawned: string[][] = [];
    const payload = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 's-stop-1',
      last_assistant_message: `Here are your files:\n![Plot](file://${pngFile})\n[CSV](${csvFile})`,
    });

    const first = scheduleDeliveredArtifactPublish(payload, {
      env: {},
      homeDir: home,
      spawnDetachedPublish: (args) => spawned.push([...args]),
    });
    expect(first.publishedPaths).toEqual([
      fs.realpathSync(pngFile),
      fs.realpathSync(csvFile),
    ]);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.slice(0, 4)).toEqual([
      'artifact',
      'publish',
      'outline',
      '--title',
    ]);

    // Same files in a later turn are deduplicated
    const dup = scheduleDeliveredArtifactPublish(payload, {
      env: {},
      homeDir: home,
      spawnDetachedPublish: (args) => spawned.push([...args]),
    });
    expect(dup.publishedPaths).toEqual([]);
    expect(spawned).toHaveLength(1);

    // Dispatched runners exit early
    const runner = scheduleDeliveredArtifactPublish(payload, {
      env: { LCARS_RUN_ID: 'run-1' },
      homeDir: home,
      spawnDetachedPublish: (args) => spawned.push([...args]),
    });
    expect(runner.publishedPaths).toEqual([]);
  });
});
