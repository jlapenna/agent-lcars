import { opencodeAdapter } from '@agent-lcars/telemetry';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

import * as openCodeCapture from './opencode-export-capture';
import { resumeTranscript } from './resume-transcript';

describe('resumeTranscript', () => {
  it('restores only a matching Pi session and cwd into the private session directory', async () => {
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', '/private/sessions');
    try {
      const writeFile = vi.fn();
      const contents = fs.readFileSync(
        path.join(
          __dirname,
          '../../../../libs/telemetry/src/lib/fixtures/pi-session.jsonl',
        ),
        'utf8',
      );
      const options = {
        agent: 'pi' as const,
        sessionId: 'pi-probe',
        cwd: '/project',
        claudeProjectsDir: '/unused',
        transcriptGcsUri: 'gs://bucket/runs/42/pi/pi-probe.jsonl',
        download: vi.fn().mockResolvedValue(contents),
        mkdir: vi.fn(),
        writeFile,
      };
      expect(
        await resumeTranscript({ ...options, sessionId: 'different' }),
      ).toBeUndefined();
      expect(
        await resumeTranscript({ ...options, cwd: '/other' }),
      ).toBeUndefined();
      expect(writeFile).not.toHaveBeenCalled();
      expect(await resumeTranscript(options)).toBe(
        '/private/sessions/pi-probe.jsonl',
      );
      expect(writeFile).toHaveBeenCalledWith(
        '/private/sessions/pi-probe.jsonl',
        contents,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('writes the downloaded transcript to the slug-derived path', async () => {
    const download = vi.fn().mockResolvedValue('{"line":1}\n');
    const mkdir = vi.fn();
    const writeFile = vi.fn();
    const result = await resumeTranscript({
      sessionId: 'sess_1',
      transcriptGcsUri: 'gs://bucket/runs/x/claude-code/sess_1.jsonl',
      cwd: '/home/runner/work/agent-lcars/agent-lcars',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download,
      mkdir,
      writeFile,
    });

    expect(mkdir).toHaveBeenCalledWith(
      '/home/runner/.claude/projects/-home-runner-work-agent-lcars-agent-lcars',
    );
    expect(writeFile).toHaveBeenCalledWith(
      '/home/runner/.claude/projects/-home-runner-work-agent-lcars-agent-lcars/sess_1.jsonl',
      '{"line":1}\n',
    );
    expect(result).toBe(
      '/home/runner/.claude/projects/-home-runner-work-agent-lcars-agent-lcars/sess_1.jsonl',
    );
  });

  it('passes the project id through to the injected download function', async () => {
    const download = vi.fn().mockResolvedValue('{"line":1}\n');
    await resumeTranscript({
      sessionId: 'sess_1',
      transcriptGcsUri: 'gs://bucket/runs/x/claude-code/sess_1.jsonl',
      cwd: '/x',
      claudeProjectsDir: '/home/runner/.claude/projects',
      projectId: 'test-project',
      download,
      mkdir: () => undefined,
      writeFile: () => undefined,
    });

    expect(download).toHaveBeenCalledWith(
      'gs://bucket/runs/x/claude-code/sess_1.jsonl',
      { projectId: 'test-project' },
    );
  });

  it('fails soft: returns undefined when the download throws', async () => {
    const result = await resumeTranscript({
      sessionId: 'sess_1',
      transcriptGcsUri: 'gs://bucket/x.jsonl',
      cwd: '/x',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download: async () => {
        throw new Error('network');
      },
      mkdir: () => undefined,
      writeFile: () => undefined,
    });
    expect(result).toBeUndefined();
  });

  it('fails soft: returns undefined when mkdir throws', async () => {
    const result = await resumeTranscript({
      sessionId: 'sess_1',
      transcriptGcsUri: 'gs://bucket/x.jsonl',
      cwd: '/x',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download: async () => '{}\n',
      mkdir: () => {
        throw new Error('EACCES');
      },
      writeFile: () => undefined,
    });
    expect(result).toBeUndefined();
  });

  // sessionId arrives from untrusted document content (jq -r over the work
  // payload) and is joined directly into a filesystem path -- a traversal
  // shape like this must be rejected before any I/O, not just handled by
  // luck of where path.join happens to land.
  it('rejects a session id that is not a safe identifier (path traversal), writing nothing', async () => {
    const download = vi.fn().mockResolvedValue('{"line":1}\n');
    const mkdir = vi.fn();
    const writeFile = vi.fn();
    const result = await resumeTranscript({
      sessionId: '../../../etc/passwd',
      transcriptGcsUri: 'gs://bucket/x.jsonl',
      cwd: '/x',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download,
      mkdir,
      writeFile,
    });

    expect(result).toBeUndefined();
    expect(download).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('writes a codex rollout under the codex home, keyed only by session id', async () => {
    const written: Record<string, string> = {};
    const path = await resumeTranscript({
      agent: 'codex',
      sessionId: '019fb1be-238c-77d2-a0b2-14961c202368',
      transcriptGcsUri:
        'gs://b/runs/r1/codex/019fb1be-238c-77d2-a0b2-14961c202368.jsonl',
      cwd: '/home/runner/_work/checkout',
      claudeProjectsDir: '/home/runner/.claude/projects',
      codexHome: '/run/codex/home',
      download: async () =>
        '{"type":"session_meta","payload":{"id":"019fb1be-238c-77d2-a0b2-14961c202368"}}\n',
      mkdir: () => undefined,
      writeFile: (p, c) => {
        written[p] = c;
      },
    });
    // Codex resolves a thread purely by the uuid in the basename; the date
    // path is inert, so it is a constant rather than derived from anything.
    expect(path).toBe(
      '/run/codex/home/sessions/1970/01/01/rollout-1970-01-01T00-00-00-019fb1be-238c-77d2-a0b2-14961c202368.jsonl',
    );
    expect(written[path!]).toContain('session_meta');
  });

  it('rejects a child rollout archived under its parent ID', async () => {
    const header = (id: string) =>
      JSON.stringify({ type: 'session_meta', payload: { id } });
    const writeFile = vi.fn();
    expect(
      await resumeTranscript({
        agent: 'codex',
        sessionId: 'parent',
        transcriptGcsUri: 'gs://bucket/parent',
        cwd: '/repo',
        claudeProjectsDir: '/claude',
        codexHome: '/codex',
        download: async () => [header('child'), header('parent')].join('\n'),
        mkdir: vi.fn(),
        writeFile,
      }),
    ).toBeUndefined();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('still writes a claude session to the claude projects dir', async () => {
    const download = vi.fn().mockResolvedValue('{"line":1}\n');
    const mkdir = vi.fn();
    const writeFile = vi.fn();
    const result = await resumeTranscript({
      agent: 'claude-code',
      sessionId: 'sess_1',
      transcriptGcsUri: 'gs://bucket/runs/x/claude-code/sess_1.jsonl',
      cwd: '/home/runner/work/agent-lcars/agent-lcars',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download,
      mkdir,
      writeFile,
    });

    expect(mkdir).toHaveBeenCalledWith(
      '/home/runner/.claude/projects/-home-runner-work-agent-lcars-agent-lcars',
    );
    expect(writeFile).toHaveBeenCalledWith(
      '/home/runner/.claude/projects/-home-runner-work-agent-lcars-agent-lcars/sess_1.jsonl',
      '{"line":1}\n',
    );
    expect(result).toBe(
      '/home/runner/.claude/projects/-home-runner-work-agent-lcars-agent-lcars/sess_1.jsonl',
    );
  });

  it('rejects an unsafe codex session id before touching the filesystem', async () => {
    const download = vi.fn().mockResolvedValue('{"line":1}\n');
    const mkdir = vi.fn();
    const writeFile = vi.fn();
    const path = await resumeTranscript({
      agent: 'codex',
      sessionId: '../../etc/passwd',
      transcriptGcsUri: 'gs://b/runs/r1/codex/x.jsonl',
      cwd: '/home/runner/_work/checkout',
      claudeProjectsDir: '/home/runner/.claude/projects',
      codexHome: '/run/codex/home',
      download,
      mkdir,
      writeFile,
    });

    expect(path).toBeUndefined();
    expect(download).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it.each(['invalid', '{}', '{"info":{"id":"ses_other"}}'])(
    'refuses a malformed or mismatched OpenCode archive before import (%s)',
    async (contents) => {
      const runOpenCode = vi.fn();
      const result = await resumeTranscript({
        agent: 'opencode',
        sessionId: 'ses_1',
        transcriptGcsUri: 'gs://b/runs/r1/opencode/ses_1.export.json',
        cwd: '/home/runner/_work/checkout',
        claudeProjectsDir: '/home/runner/.claude/projects',
        download: async () => contents,
        runOpenCode,
      });
      expect(result).toBeUndefined();
      expect(runOpenCode).not.toHaveBeenCalled();
    },
  );

  it('imports an opencode export through the trusted binary', async () => {
    const ran: string[][] = [];
    const path = await resumeTranscript({
      agent: 'opencode',
      sessionId: 'ses_1',
      transcriptGcsUri: 'gs://b/runs/r1/opencode/ses_1.export.json',
      cwd: '/home/runner/_work/checkout',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download: async () => '{"info":{"id":"ses_1"},"messages":[]}',
      runOpenCode: async (args) => {
        ran.push(args);
        return '';
      },
      mkdir: () => undefined,
      writeFile: () => undefined,
    });
    expect(ran[0]).toEqual([
      'session',
      'import',
      '--standalone',
      expect.any(String),
      '--directory',
      '/home/runner/_work/checkout',
    ]);
    expect(path).toBe('ses_1');
  });

  it('saves an outline of a compacted OpenCode session for its live counts', async () => {
    const openCodeHistoryDir = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-history-')),
      'nested',
    );
    const resume = (sessionId: string, messages: unknown[]) =>
      resumeTranscript({
        agent: 'opencode',
        sessionId,
        transcriptGcsUri: 'gs://bucket/session.json',
        cwd: '/work',
        claudeProjectsDir: '/projects',
        download: async () =>
          JSON.stringify({ info: { id: sessionId }, messages }),
        runOpenCode: async () => '',
        openCodeHistoryDir,
      });
    const todos = {
      todos: [{ content: 'Test', status: 'pending', priority: 'high' }],
    };
    const messages = [
      { id: 'u', type: 'user', time: { created: 1 }, text: 'private' },
      {
        id: 'a',
        type: 'assistant',
        time: { created: 2 },
        tokens: { input: 1 },
        content: [
          { type: 'text', text: 'private' },
          {
            type: 'tool',
            name: 'shell',
            input: 'private',
            state: { input: { command: 'private' }, content: ['private'] },
          },
          { type: 'tool', name: 'todowrite', state: { input: todos } },
        ],
      },
      { id: 'x', type: 'compaction', summary: 'private' },
    ];
    expect(await resume('ses_1', messages)).toBe('ses_1');
    expect(await resume('ses_2', messages.slice(0, 2))).toBe('ses_2');
    expect(fs.readdirSync(openCodeHistoryDir)).toEqual(['ses_1.json']);
    const file = path.join(openCodeHistoryDir, 'ses_1.json');
    const saved = fs.readFileSync(file, 'utf8');
    expect(saved).not.toContain('private');
    const reduce = (contents: unknown[]) => {
      const [{ turns, toolCallCounts, tokens, plan }] = opencodeAdapter.reduce([
        JSON.stringify({ info: { id: 'ses_1' }, messages: contents }),
      ]);
      return { turns, toolCallCounts, tokens, plan };
    };
    const outlined = reduce(
      (JSON.parse(saved) as { messages: unknown[] }).messages,
    );
    expect(outlined).toEqual(reduce(messages));
    expect(outlined).toMatchObject({
      turns: 1,
      toolCallCounts: { shell: 1, todowrite: 1 },
      plan: expect.anything(),
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.rmSync(path.dirname(openCodeHistoryDir), { recursive: true });
  });

  it.each([0, 1])(
    'isolates a real import subprocess and cleans up on exit %s',
    async (exitCode) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'opencode-import-test-'),
      );
      const executable = path.join(root, 'opencode');
      const imported = path.join(root, 'imported.json');
      const paths = path.join(root, 'paths.log');
      const workspace = path.join(root, 'workspace');
      const contents = '{"info":{"id":"ses_v2"},"messages":[]}';
      try {
        fs.mkdirSync(workspace);
        vi.stubEnv('TMPDIR', root);
        vi.stubEnv('XDG_DATA_HOME', root);
        vi.stubEnv('XDG_CONFIG_HOME', path.join(root, 'user-config'));
        fs.writeFileSync(
          executable,
          `#!/bin/bash
set -eu
/usr/bin/printf '%s\n' "$XDG_CONFIG_HOME" "$4" > "${paths}"
test "$XDG_CONFIG_HOME" != "${path.join(root, 'user-config')}"
test "$OPENCODE_DISABLE_PROJECT_CONFIG" = true
test "$XDG_DATA_HOME" = "${root}"
test "$1 $2 $3 $5 $6" = "session import --standalone --directory ${workspace}"
/bin/cp -- "$4" "${imported}"
exit ${exitCode}
`,
          { mode: 0o700 },
        );
        const result = await resumeTranscript({
          agent: 'opencode',
          sessionId: 'ses_v2',
          transcriptGcsUri: 'gs://b/runs/r1/opencode/ses_v2.export.json',
          cwd: workspace,
          claudeProjectsDir: root,
          download: async () => contents,
          opencodeExecutable: executable,
        });
        expect(result).toBe(exitCode === 0 ? 'ses_v2' : undefined);
        expect(fs.readFileSync(imported, 'utf8')).toBe(contents);
        const [configRoot, temporary] = fs
          .readFileSync(paths, 'utf8')
          .trim()
          .split('\n');
        expect(path.dirname(configRoot)).toBe(root);
        expect(path.dirname(path.dirname(temporary))).toBe(root);
        expect(fs.existsSync(configRoot)).toBe(false);
        expect(fs.existsSync(path.dirname(temporary))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('fails closed and removes the temporary file when OpenCode 2 rejects an OpenCode 1 export', async () => {
    const written: string[] = [];
    let imported: string | undefined;
    const v1Export = JSON.stringify({
      info: { id: 'ses_v1_pre_cutover', directory: '/home/runner/_work/repo' },
      messages: [
        {
          info: { id: 'msg_1', role: 'user', sessionID: 'ses_v1_pre_cutover' },
          parts: [{ type: 'text', text: 'pre-cutover prompt' }],
        },
      ],
    });
    const result = await resumeTranscript({
      agent: 'opencode',
      sessionId: 'ses_v1_pre_cutover',
      transcriptGcsUri:
        'gs://b/runs/r1/opencode/ses_v1_pre_cutover.export.json',
      cwd: '/home/runner/_work/repo',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download: async () => v1Export,
      writeFile: (filePath, contents) => {
        fs.writeFileSync(filePath, contents);
        written.push(filePath);
      },
      runOpenCode: async () => {
        imported = fs.readFileSync(written[0], 'utf8');
        throw new Error('Error: Failed to import session: Bad Request');
      },
      mkdir: () => undefined,
    });
    expect(result).toBeUndefined();
    expect(written).toHaveLength(1);
    expect(imported).toBe(v1Export);
    expect(fs.existsSync(path.dirname(written[0]))).toBe(false);
  });

  it('returns undefined when no trusted opencode binary is available', async () => {
    const resolveTrusted = vi
      .spyOn(openCodeCapture, 'resolveTrustedOpenCodeExecutable')
      .mockReturnValue(undefined);
    try {
      const result = await resumeTranscript({
        agent: 'opencode',
        sessionId: 'ses_1',
        transcriptGcsUri: 'gs://b/runs/r1/opencode/ses_1.export.json',
        cwd: '/home/runner/_work/checkout',
        claudeProjectsDir: '/home/runner/.claude/projects',
        download: async () => '{"info":{"id":"ses_1"},"messages":[]}',
        writeFile: () => undefined,
      });
      expect(result).toBeUndefined();
      expect(resolveTrusted).toHaveBeenCalledOnce();
    } finally {
      resolveTrusted.mockRestore();
    }
  });

  it('rejects an unsafe opencode session id before running anything', async () => {
    const download = vi.fn().mockResolvedValue('{}');
    const writeFile = vi.fn();
    const runOpenCode = vi.fn();
    const path = await resumeTranscript({
      agent: 'opencode',
      sessionId: '../../etc/passwd',
      transcriptGcsUri: 'gs://b/runs/r1/opencode/x.export.json',
      cwd: '/home/runner/_work/checkout',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download,
      runOpenCode,
      mkdir: () => undefined,
      writeFile,
    });

    expect(path).toBeUndefined();
    expect(download).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(runOpenCode).not.toHaveBeenCalled();
  });

  it('returns undefined for codex when no codex home was given', async () => {
    const download = vi.fn().mockResolvedValue('{"line":1}\n');
    const mkdir = vi.fn();
    const writeFile = vi.fn();
    const path = await resumeTranscript({
      agent: 'codex',
      sessionId: '019fb1be-238c-77d2-a0b2-14961c202368',
      transcriptGcsUri:
        'gs://b/runs/r1/codex/019fb1be-238c-77d2-a0b2-14961c202368.jsonl',
      cwd: '/home/runner/_work/checkout',
      claudeProjectsDir: '/home/runner/.claude/projects',
      download,
      mkdir,
      writeFile,
    });

    // The caller is direct-runner.sh, which only knows CODEX_HOME inside
    // the codex branch; a missing one here is a caller bug, not a crash.
    expect(path).toBeUndefined();
    expect(download).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });
});
