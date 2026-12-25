import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LCARS_TOOLS, runLcarsCommand } from './lcars-tools';
import { callLcarsTool } from './mcp-server';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
});

function argv(name: string, input: Record<string, unknown>): string[] {
  const tool = LCARS_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.argv(tool.input.parse(input));
}

describe('LCARS_TOOLS', () => {
  it.each([
    [
      'watch',
      {
        key: 'github:pr:o/r#1',
        kinds: ['review', 'merged'],
        until: 'merged',
        excludeSelf: true,
        deliver: 'idle',
      },
      'watch --json --kinds=review,merged --until=merged --exclude-self --deliver=idle -- github:pr:o/r#1',
    ],
    ['list_watches', {}, 'watches --json'],
    ['unwatch', { id: 'abc' }, 'unwatch --json -- abc'],
    [
      'publish_artifact',
      { title: 'T', files: ['/a/b.csv'], watch: false },
      'artifact publish outline --json --title T --no-watch -- /a/b.csv',
    ],
    [
      'register_artifact',
      { target: 'https://x.test/1', title: 'T', provider: 'x1c' },
      'artifact register --json --title T --provider x1c -- https://x.test/1',
    ],
    [
      'get_artifact_feedback',
      { artifact: 'doc', since: 'c' },
      'artifact feedback --since c -- doc',
    ],
    [
      'publish_blob',
      { prefix: 'a/b', files: ['/a/b.tar'] },
      'artifact publish garage --json --prefix a/b -- /a/b.tar',
    ],
    ['set_session_title', { title: null }, 'session title --clear'],
    ['get_work_owner', { reference: 'o/r#1' }, 'work owner --json o/r#1'],
  ])('%s runs its lcars command', (name, input, expected) => {
    expect(argv(name, input).join(' ')).toBe(expected);
  });

  it('refuses a relative path and an unknown field', () => {
    expect(() =>
      argv('publish_artifact', { title: 'T', files: ['report.md'] }),
    ).toThrow('absolute path');
    expect(() => argv('list_watches', { session: 'other' })).toThrow();
    // An rclone config can name commands for rclone to run.
    expect(() =>
      argv('publish_blob', {
        prefix: 'a',
        files: ['/a'],
        rcloneConfig: '/tmp/x',
      }),
    ).toThrow();
  });

  it('refuses text the command would read as a flag', () => {
    expect(() => argv('set_session_title', { title: '--clear' })).toThrow(
      'must not start with',
    );
  });

  it('says how to name an issue when given a URL', () => {
    expect(() =>
      argv('get_work_owner', { reference: 'https://github.com/o/r/issues/1' }),
    ).toThrow('must be owner/repo#123');
  });
});

describe('callLcarsTool', () => {
  const env = { HOME: '/home/u' };
  const meta = { threadId: 'thread-1' };

  it('runs nothing when the caller is unknown', async () => {
    const run = vi.fn();
    const result = await callLcarsTool('codex', ['watches'], undefined, {
      env,
      parentPid: 1,
      run,
    });
    expect(result.isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('returns a warning with a success and flags a nonzero exit', async () => {
    const call = (exitCode: number) =>
      callLcarsTool('codex', ['watches'], meta, {
        env,
        parentPid: 1,
        run: async () => ({ exitCode, stdout: 'out', stderr: 'warned' }),
      });
    expect(await call(0)).toEqual({
      content: [{ type: 'text', text: 'out\nwarned' }],
    });
    expect((await call(1)).isError).toBe(true);
  });

  it("writes the calling session's status through the real command", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-mcp-'));
    roots.push(home);
    const result = await callLcarsTool(
      'codex',
      argv('set_session_status', { status: 'testing' }),
      meta,
      { env: { HOME: home }, parentPid: 1 },
    );
    expect(result.isError).toBeUndefined();
    const file = path.join(
      home,
      '.local/state/agent-lcars/session-status/thread-1.json',
    );
    expect(fs.readFileSync(file, 'utf8')).toContain('testing');
  });
});

describe('runLcarsCommand', () => {
  it('drops the help text of a refused command', async () => {
    const outcome = await runLcarsCommand(['watch', '--bogus'], {});
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('--bogus');
    expect(outcome.stderr).not.toContain('Usage:');
  });
});
