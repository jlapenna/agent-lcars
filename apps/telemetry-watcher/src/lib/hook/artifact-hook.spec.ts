import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { evaluateArtifactHook } from './artifact-hook';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-art-hook-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('artifact-hook (Tier A & Tier B)', () => {
  it('fast-path exits on non-matching tools before calling privacy gate', async () => {
    const isAllowedCwd = vi.fn(() => true);
    const res = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }),
      { env: {}, isAllowedCwd },
    );
    expect(res).toEqual({});
    expect(isAllowedCwd).not.toHaveBeenCalled();
  });

  it('rejects unadmitted repositories via privacy gate', async () => {
    const home = makeTempDir();
    const plansDir = path.join(home, '.claude', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const planFile = path.join(plansDir, 'plan.md');
    fs.writeFileSync(planFile, '# Plan\n');

    const res = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's1',
        cwd: '/private/unadmitted',
        tool_name: 'Write',
        tool_input: { file_path: planFile },
      }),
      { env: {}, homeDir: home, isAllowedCwd: () => false },
    );
    expect(res).toEqual({});
  });

  it('emits deduplicated Tier A nudge for ~/.claude/plans/*.md and re-nudges on content change', async () => {
    const home = makeTempDir();
    const plansDir = path.join(home, '.claude', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const planFile = path.join(plansDir, 'design.md');
    fs.writeFileSync(planFile, '# V1\n');

    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 's1',
      cwd: '/home/jlapenna/p/agent-lcars',
      tool_name: 'Write',
      tool_input: { file_path: planFile },
    });

    const first = await evaluateArtifactHook(payload, {
      env: {},
      homeDir: home,
      isAllowedCwd: () => true,
    });
    expect(first.tier).toBe('A');
    expect(first.additionalContext).toContain('lcars artifact publish outline');

    // Same content is deduplicated
    const dup = await evaluateArtifactHook(payload, {
      env: {},
      homeDir: home,
      isAllowedCwd: () => true,
    });
    expect(dup).toEqual({});

    // Modified content gets a new nudge
    fs.writeFileSync(planFile, '# V2\n');
    const updated = await evaluateArtifactHook(payload, {
      env: {},
      homeDir: home,
      isAllowedCwd: () => true,
    });
    expect(updated.tier).toBe('A');
  });

  it('uses (size, mtimeMs) fallback for > 4 MiB files without error', async () => {
    const home = makeTempDir();
    const bigFile = path.join(home, 'scratch', 'large.html');
    fs.mkdirSync(path.dirname(bigFile), { recursive: true });
    fs.writeFileSync(bigFile, Buffer.alloc(4 * 1024 * 1024 + 64, 65));

    const res = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's1',
        cwd: '/home/jlapenna/p/agent-lcars',
        tool_name: 'Write',
        tool_input: { file_path: bigFile },
      }),
      { env: {}, homeDir: home, isAllowedCwd: () => true },
    );
    expect(res.tier).toBe('A');
    expect(res.additionalContext).toContain('large.html');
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

    // Duplicate response for same URL is deduplicated
    const second = await evaluateArtifactHook(payload, {
      env: {},
      homeDir: home,
      isAllowedCwd: () => true,
      spawnDetachedRegister: (args) => spawned.push([...args]),
    });
    expect(second).toEqual({});
    expect(spawned).toHaveLength(1);
  });

  it('exits early on runners when LCARS_RUN_ID is set', async () => {
    const home = makeTempDir();
    const plansDir = path.join(home, '.claude', 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    const planFile = path.join(plansDir, 'runner.md');
    fs.writeFileSync(planFile, '# Runner\n');

    const isAllowedCwd = vi.fn(() => true);
    const res = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's1',
        cwd: '/home/jlapenna/p/agent-lcars',
        tool_name: 'Write',
        tool_input: { file_path: planFile },
      }),
      { env: { LCARS_RUN_ID: 'run-123' }, homeDir: home, isAllowedCwd },
    );
    expect(res).toEqual({});
    expect(isAllowedCwd).not.toHaveBeenCalled();
  });

  it('nudges on Codex apply_patch and shell/exec tools writing shareable files, and OpenCode lowercase write', async () => {
    const home = makeTempDir();
    const outDir = path.join(home, 'scratch');
    fs.mkdirSync(outDir, { recursive: true });
    const pngFile = path.join(outDir, 'deck-elecrow-attachment.png');
    const stepFile = path.join(outDir, 'deck-elecrow-open.step');
    const htmlFile = path.join(outDir, 'report.html');
    fs.writeFileSync(pngFile, 'PNG');
    fs.writeFileSync(stepFile, 'STEP');
    fs.writeFileSync(htmlFile, '<h1>ok</h1>');

    // Codex exec writing PNG + STEP
    const execRes = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's-codex-exec',
        cwd: outDir,
        tool_name: 'exec',
        tool_input: {
          command: `python3 render.py --out ${pngFile} ${stepFile}`,
        },
      }),
      { env: {}, homeDir: home, isAllowedCwd: () => true },
    );
    expect(execRes.tier).toBe('A');
    expect(execRes.additionalContext).toContain(pngFile);
    expect(execRes.additionalContext).toContain(stepFile);

    // Codex apply_patch adding an HTML file
    const patchRes = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's-codex-patch',
        cwd: outDir,
        tool_name: 'apply_patch',
        tool_input: `*** Begin Patch\n*** Add File: ${htmlFile}\n+<h1>ok</h1>\n*** End Patch`,
      }),
      { env: {}, homeDir: home, isAllowedCwd: () => true },
    );
    expect(patchRes.tier).toBe('A');
    expect(patchRes.additionalContext).toContain(htmlFile);

    // OpenCode lowercase write with filePath
    const ocFile = path.join(outDir, 'chart.svg');
    fs.writeFileSync(ocFile, '<svg/>');
    const ocRes = await evaluateArtifactHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's-opencode',
        cwd: outDir,
        tool_name: 'write',
        tool_input: { filePath: ocFile },
      }),
      { env: {}, homeDir: home, isAllowedCwd: () => true },
    );
    expect(ocRes.tier).toBe('A');
    expect(ocRes.additionalContext).toContain(ocFile);
  });
});
