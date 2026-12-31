import { DatabaseSync } from 'node:sqlite';

import { logger } from '@agent-lcars/logging';
import {
  parseTranscriptTimeline,
  SessionDoc,
  SessionWrite,
} from '@agent-lcars/telemetry';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

import { finalizeSidecar } from './finalize';
import { captureOpenCodeExports } from './opencode-export-capture';
import { RunnerConfig } from './runner-config';
import { SessionStore } from './store';
import { UploadTranscriptOptions } from './transcript-upload';

/** A Codex CLI rollout transcript, mirroring runner.spec.ts's own
 * CODEX_TRANSCRIPT fixture (kept separate rather than shared/exported since
 * both files' copies are meant to stay simple, self-contained JSONL
 * literals, not indirection through a shared builder). */
const CODEX_TRANSCRIPT = [
  JSON.stringify({
    timestamp: '2026-07-27T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id: 'codex-runner-session',
      cwd: '/home/runner/_work/agent-lcars/agent-lcars',
      model: 'gpt-5.6',
      approval_policy: 'on-request',
      instructions: 'Port the queue runtime',
    },
  }),
  JSON.stringify({
    timestamp: '2026-07-27T10:00:05.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 120,
          cached_input_tokens: 40,
          output_tokens: 30,
        },
      },
    },
  }),
].join('\n');

/** Same fixture shape as runner.spec.ts's ISSUE_AGENT_TRANSCRIPT. The
 * QueueExecutor finalizer supplies `source: 'issue-agent'`. */
const ISSUE_AGENT_TRANSCRIPT = (sessionId: string, timestamp: string) =>
  [
    JSON.stringify({
      isSidechain: false,
      type: 'user',
      uuid: `${sessionId}-u1`,
      timestamp,
      sessionId,
      cwd: '/home/runner/work/members/members',
      gitBranch: 'main',
      message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
    }),
    JSON.stringify({
      isSidechain: false,
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      timestamp,
      sessionId,
      message: {
        model: 'claude-sonnet-5',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }),
  ].join('\n');

function createFakeStore() {
  const upserts: SessionDoc[] = [];
  const store: SessionStore = {
    isTranscriptDeleted: async () => false,
    async upsertSession(write: SessionWrite) {
      upserts.push(write.doc);
    },
  };
  return { store, upserts };
}

function createFakeUploader() {
  const uploads: UploadTranscriptOptions[] = [];
  const uploadTranscript = vi.fn(async (options: UploadTranscriptOptions) => {
    uploads.push(options);
  });
  return { uploadTranscript, uploads };
}

/** Mirrors runner.spec.ts's own constant of the same name/purpose — see its
 * doc comment. Every test below that doesn't explicitly exercise the
 * status overlay (the "session-status overlay (issue #1289)" describe
 * block) doubles as a regression guard that finalize behaves identically
 * to before #1289 when no overlay exists. */
const NO_OVERLAY_STATE_DIR = '/nonexistent/agent-lcars-session-state-fixture';

function baseConfig(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    repo: { owner: 'jlapenna', name: 'agent-lcars' },
    claudeProjectsDir: '/home/runner/.claude/projects',
    codexSessionsDir: '/home/runner/.codex/sessions',
    opencodeExportsDir: '/tmp/agent-lcars-opencode-exports',
    opencodeWorkspaceDir: '/home/runner/_work/agent-lcars/agent-lcars',
    sessionStateDir: NO_OVERLAY_STATE_DIR,
    ...overrides,
  };
}

describe('finalizeSidecar', () => {
  it('discovers flat Pi session files and archives the ended session', async () => {
    const piAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-finalize-'));
    try {
      const { store, upserts } = createFakeStore();
      const { uploadTranscript, uploads } = createFakeUploader();
      fs.mkdirSync(path.join(piAgentDir, 'sessions'));
      fs.copyFileSync(
        path.join(
          __dirname,
          '../../../../libs/telemetry/src/lib/fixtures/pi-session.jsonl',
        ),
        path.join(piAgentDir, 'sessions/timestamp_pi-probe.jsonl'),
      );
      await finalizeSidecar({
        config: baseConfig({
          piAgentDir,
          runId: '42',
          archiveBucket: 'bucket',
          opencodeResolvedModel: 'local-model',
          opencodeExportsDir: path.join(piAgentDir, 'absent'),
        }),
        store,
        uploadTranscript,
        captureOpenCodeExports: vi.fn(),
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
      });
      expect(uploads.map((u) => u.object)).toEqual([
        'runs/42/pi/pi-probe.jsonl',
      ]);
      expect(upserts[0]).toMatchObject({
        agent: 'pi',
        resolvedModel: 'local-model',
        renderable: true,
        liveness: 'ended',
        transcriptGcsUri: 'gs://bucket/runs/42/pi/pi-probe.jsonl',
      });
    } finally {
      fs.rmSync(piAgentDir, { recursive: true, force: true });
    }
  });
  it('archives only the exported sessions of a Goose job, without its secrets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goose-finalize-'));
    try {
      const { store, upserts } = createFakeStore();
      const { uploadTranscript, uploads } = createFakeUploader();
      const captureOpenCodeExports = vi.fn();
      fs.mkdirSync(path.join(dir, 'sessions'));
      fs.writeFileSync(
        path.join(dir, 'sessions/session-1.jsonl'),
        fs
          .readFileSync(
            path.join(
              __dirname,
              '../../../../libs/telemetry/src/lib/fixtures/timeline-goose.jsonl',
            ),
            'utf8',
          )
          .replace('"contents"', '"contents twelve-chars"'),
      );
      // The real loader reads what the job runner hands over.
      fs.writeFileSync(
        path.join(dir, 'values.json'),
        JSON.stringify({
          held: [],
          delivered: ['{"password":"twelve-chars"}'],
        }),
      );
      vi.stubEnv('LCARS_REDACT_VALUES_FILE', path.join(dir, 'values.json'));
      // Another harness the recipe started.
      fs.mkdirSync(path.join(dir, 'claude/project'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'claude/project/other.jsonl'),
        '{"sessionId":"other"}',
      );
      await finalizeSidecar({
        config: baseConfig({
          gooseTranscriptsDir: dir,
          claudeProjectsDir: path.join(dir, 'claude'),
          runId: '42',
          archiveBucket: 'bucket',
        }),
        store,
        uploadTranscript,
        captureOpenCodeExports,
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
      });
      expect(captureOpenCodeExports).not.toHaveBeenCalled();
      expect(uploads.map((u) => u.object)).toEqual([
        'runs/42/goose/session-1.jsonl',
      ]);
      expect(String(uploads[0]?.contents)).toContain('contents [REDACTED]');
      expect(upserts[0]).toMatchObject({
        agent: 'goose',
        renderable: true,
        liveness: 'ended',
        transcriptGcsUri: 'gs://bucket/runs/42/goose/session-1.jsonl',
      });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('archives nothing of a Goose job whose credential is too short to remove', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goose-finalize-'));
    try {
      const { store, upserts } = createFakeStore();
      const { uploadTranscript, uploads } = createFakeUploader();
      fs.mkdirSync(path.join(dir, 'sessions'));
      fs.writeFileSync(
        path.join(dir, 'sessions/session-1.jsonl'),
        '{"type":"goose_session","version":1,"sessionId":"session-1","timestamp":"2026-12-31T00:00:00Z"}\n{"type":"failure","timestamp":"2026-12-31T00:00:01Z","message":"password s3cr3t"}\n',
      );
      fs.writeFileSync(
        path.join(dir, 'values.json'),
        JSON.stringify({
          held: [],
          delivered: ['{"password":"s3cr3t"}'],
        }),
      );
      vi.stubEnv('LCARS_REDACT_VALUES_FILE', path.join(dir, 'values.json'));
      await expect(
        finalizeSidecar({
          config: baseConfig({
            gooseTranscriptsDir: dir,
            runId: '42',
            archiveBucket: 'bucket',
          }),
          store,
          uploadTranscript,
          resolveGitBranch: async () => undefined,
          resolveGitRepo: async () => undefined,
        }),
      ).rejects.toThrow('too short to remove safely');
      expect(uploads).toEqual([]);
      expect(upserts).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('ships a doc with liveness ended, regardless of process/heartbeat state', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const files = {
      '/home/runner/.claude/projects/proj/session-a.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-a', '2026-07-19T10:00:00.000Z'),
    };

    await finalizeSidecar({
      config: baseConfig({
        runId: '999888777',
        intentId: 'octo/example#3107/r1',
        issueNumber: 3107,
      }),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      source: 'issue-agent',
      liveness: 'ended',
      runId: '999888777',
      intentId: 'octo/example#3107/r1',
      issueNumber: 3107,
    });
  });

  it('uploads the raw transcript and attaches transcriptGcsUri when a bucket is configured', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const content = ISSUE_AGENT_TRANSCRIPT(
      'session-b',
      '2026-07-19T10:00:00.000Z',
    );
    const files = {
      '/home/runner/.claude/projects/proj/session-b.jsonl': content,
    };

    await finalizeSidecar({
      config: baseConfig({
        runId: '42',
        archiveBucket: 'agent-lcars-session-archive',
      }),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads).toEqual([
      {
        projectId: undefined,
        bucket: 'agent-lcars-session-archive',
        object: 'runs/42/claude-code/session-b.jsonl',
        contents: content,
        customTime: new Date('2026-07-19T10:00:00.000Z'),
      },
    ]);
    expect(upserts[0]?.transcriptArchive).toMatchObject({
      status: 'available',
      mainFile:
        'gs://agent-lcars-session-archive/runs/42/claude-code/session-b.jsonl',
      folder: 'gs://agent-lcars-session-archive/runs/42/claude-code/session-b/',
      bytes: Buffer.byteLength(content),
      sourceBytes: Buffer.byteLength(content),
      expiresAt: '2026-10-17T10:00:00.000Z',
    });
    expect(upserts[0]).toMatchObject({
      transcriptGcsUri:
        'gs://agent-lcars-session-archive/runs/42/claude-code/session-b.jsonl',
    });
  });

  it("archives Claude Code's tool results with secrets removed and bytes kept", async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const content = ISSUE_AGENT_TRANSCRIPT('s1', '2026-07-19T10:00:00.000Z');
    const secret = 'super-secret-value';

    await finalizeSidecar({
      config: baseConfig({ runId: '42', archiveBucket: 'b' }),
      store,
      discover: (root) =>
        root.includes('.claude') ? [`${root}/proj/s1.jsonl`] : [],
      readFile: () => content,
      discoverToolResults: () => [
        { file: '/ok', name: 'tool-results/a.txt' },
        { file: '/gone', name: 'tool-results/b.txt' },
      ],
      readCompanion: (file) => {
        if (file === '/gone') throw new Error('ENOENT');
        return Buffer.concat([
          Buffer.from([0xff, 0x00]),
          Buffer.from(`token ${secret} é`),
        ]);
      },
      secrets: [secret],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads.map((u) => u.object)).toEqual([
      'runs/42/claude-code/s1.jsonl',
      'runs/42/claude-code/s1/tool-results/a.txt',
    ]);
    const stored = Buffer.concat([
      Buffer.from([0xff, 0x00]),
      Buffer.from('token [REDACTED] é'),
    ]);
    expect(uploads[1]?.contents).toEqual(stored);
    expect(upserts[0]?.transcriptArchive).toMatchObject({
      bytes: Buffer.byteLength(content) + stored.length,
      sourceBytes: Buffer.byteLength(content),
    });
  });

  it.each([
    ['before', [true], 0],
    ['during', [false, true], 1],
  ])(
    'stores nothing when the transcript is deleted %s the upload',
    async (_, answers, uploaded) => {
      const { store, upserts } = createFakeStore();
      const { uploadTranscript, uploads } = createFakeUploader();
      const removeTranscript = vi.fn(async () => undefined);
      const isTranscriptDeleted = vi.fn(async () => answers.shift() ?? true);
      const file = '/home/runner/.claude/projects/proj/session-a.jsonl';
      await finalizeSidecar({
        config: baseConfig({ runId: '42', archiveBucket: 'b' }),
        store: { ...store, isTranscriptDeleted },
        discover: (root) => (file.startsWith(root) ? [file] : []),
        readFile: () =>
          ISSUE_AGENT_TRANSCRIPT('session-a', '2026-07-19T10:00:00.000Z'),
        secrets: [],
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript,
        removeTranscript,
      });
      expect(upserts).toEqual([]);
      expect(uploads).toHaveLength(uploaded);
      expect(removeTranscript.mock.calls).toEqual(
        uploads.map(({ object }) => [
          expect.objectContaining({ bucket: 'b', object }),
        ]),
      );
    },
  );

  it('tries to remove every file when one removal fails', async ({
    onTestFinished,
  }) => {
    const warn = vi.spyOn(logger, 'warn');
    onTestFinished(() => {
      warn.mockRestore();
    });
    const { store } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const removeTranscript = vi.fn().mockRejectedValue(new Error('down'));
    const answers = [false, true];
    const file = '/home/runner/.claude/projects/proj/session-a.jsonl';
    await finalizeSidecar({
      config: baseConfig({ runId: '42', archiveBucket: 'b' }),
      store: {
        ...store,
        isTranscriptDeleted: async () => answers.shift() ?? true,
      },
      discover: (root) => (file.startsWith(root) ? [file] : []),
      readFile: () =>
        ISSUE_AGENT_TRANSCRIPT('session-a', '2026-07-19T10:00:00.000Z'),
      discoverToolResults: () => [{ file: '/t', name: 'tool-results/t.txt' }],
      readCompanion: () => Buffer.from('t'),
      secrets: [],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
      removeTranscript,
    });
    expect(uploads).toHaveLength(2);
    const warnings = warn.mock.calls.map(([message]) => String(message));
    for (const { object } of uploads) {
      expect(warnings.find((message) => message.includes(object))).toContain(
        'repeat lcars session delete',
      );
    }
    expect(removeTranscript).toHaveBeenCalledTimes(2);
  });

  it('archives a transcript it cannot reduce under the ID in its file name', async () => {
    const writes: SessionWrite[] = [];
    const { uploadTranscript, uploads } = createFakeUploader();
    const id = '99929eb3-a69d-45aa-a3fa-2c2d34b0f151';
    const files: Record<string, string> = {
      [`/home/runner/.codex/sessions/rollout-2026-12-29T01-02-03-${id}.jsonl`]:
        '{"a":"new format"}\nsuper-secret-value',
      '/home/runner/.codex/sessions/unknown.jsonl': '{"a":1}',
    };

    await finalizeSidecar({
      config: baseConfig({ runId: '42', archiveBucket: 'b' }),
      store: {
        isTranscriptDeleted: async () => false,
        async upsertSession(write) {
          writes.push(write);
        },
      },
      discover: (root) => Object.keys(files).filter((f) => f.startsWith(root)),
      readFile: (p) => files[p] as string,
      secrets: ['super-secret-value'],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads).toEqual([
      expect.objectContaining({
        object: `runs/42/codex/${id}.jsonl`,
        contents: '{"a":"new format"}\n[REDACTED]',
      }),
    ]);
    expect(writes).toEqual([
      expect.objectContaining({
        transcriptOnly: true,
        doc: expect.objectContaining({
          sessionId: id,
          source: 'issue-agent',
          agent: 'codex',
          liveness: 'ended',
          repo: { owner: 'jlapenna', name: 'agent-lcars' },
          transcriptArchive: expect.objectContaining({
            mainFile: `gs://b/runs/42/codex/${id}.jsonl`,
          }),
        }),
      }),
    ]);
    // Nothing may offer it to a later run as a conversation to resume.
    expect(writes[0]?.doc).not.toHaveProperty('transcriptGcsUri');
  });

  it('ships Claude subagent transcripts as distinct ended child sessions without overwriting the parent transcript', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const parentId = '99929eb3-a69d-45aa-a3fa-2c2d34b0f151';
    const agentId = 'a070d6e9a0f980508';
    const childSessionId = `${parentId}--subagent--${agentId}`;
    const parentContent = ISSUE_AGENT_TRANSCRIPT(
      parentId,
      '2026-11-15T10:00:00.000Z',
    );
    const childContent = [
      JSON.stringify({
        isSidechain: true,
        type: 'user',
        uuid: 'sub-u1',
        timestamp: '2026-11-15T10:01:00.000Z',
        sessionId: parentId,
        agentId,
        cwd: '/home/runner/work/members/members',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Inspect security guardrails' }],
        },
      }),
      JSON.stringify({
        isSidechain: true,
        type: 'assistant',
        uuid: 'sub-a1',
        timestamp: '2026-11-15T10:01:05.000Z',
        sessionId: parentId,
        agentId,
        message: {
          id: 'msg-sub-a1',
          model: 'claude-opus-5-5',
          role: 'assistant',
          content: [{ type: 'text', text: 'Done' }],
          usage: {
            input_tokens: 20,
            output_tokens: 40,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 2000,
          },
        },
      }),
    ].join('\n');
    const parentFile = `/home/runner/.claude/projects/proj/${parentId}.jsonl`;
    const childFile = `/home/runner/.claude/projects/proj/${parentId}/subagents/agent-${agentId}.jsonl`;
    const files = {
      [parentFile]: parentContent,
      [childFile]: childContent,
    };

    await finalizeSidecar({
      config: baseConfig({
        runId: '77',
        intentId: 'jlapenna/agent-lcars#3400/r1',
        issueNumber: 3400,
        archiveBucket: 'agent-lcars-session-archive',
      }),
      store,
      discover: (rootPath: string) =>
        Object.keys(files).filter((f) => f.startsWith(rootPath)),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads.map((u) => u.object)).toEqual([
      `runs/77/claude-code/${parentId}.jsonl`,
      `runs/77/claude-code/subagents/${childSessionId}.jsonl`,
    ]);
    expect(upserts.map((doc) => doc.sessionId)).toEqual([
      parentId,
      childSessionId,
    ]);
    expect(upserts[1]).toMatchObject({
      sessionId: childSessionId,
      source: 'issue-agent',
      liveness: 'ended',
      agent: 'claude-code',
      model: 'claude-opus-5-5',
      turns: 1,
      runId: '77',
      intentId: 'jlapenna/agent-lcars#3400/r1',
      issueNumber: 3400,
      tokens: {
        inputTokens: 20,
        outputTokens: 40,
        cacheCreationTokens: 500,
        cacheReadTokens: 2000,
      },
      transcriptGcsUri: `gs://agent-lcars-session-archive/runs/77/claude-code/subagents/${childSessionId}.jsonl`,
    });
  });

  it.each([
    [false, true],
    [true, true],
    [false, false],
  ])(
    'keeps the parent archive when a Codex fork replays parent metadata (child first: %s, verified usage: %s)',
    async (childFirst, verifiedUsage) => {
      const { store, upserts } = createFakeStore();
      const { uploadTranscript, uploads } = createFakeUploader();
      const dir = '/home/runner/.codex/sessions';
      const child =
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: 'child',
            forked_from_id: 'codex-runner-session',
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: 'codex-runner-session' },
              },
            },
          },
        }) +
        '\n' +
        [
          CODEX_TRANSCRIPT,
          JSON.stringify({
            type: 'event_msg',
            payload: { type: 'thread_settings_applied', thread_id: 'child' },
          }),
          JSON.stringify({
            type: 'turn_context',
            payload: { model: 'gpt-6.3-astra', effort: 'medium' },
          }),
          JSON.stringify({
            type: 'token_usage_record',
            payload: {
              thread_id: 'child',
              thread_token_usage: {
                total_token_usage: {
                  input_tokens: 11,
                  cached_input_tokens: 2,
                  output_tokens: 3,
                  reasoning_output_tokens: 0,
                },
              },
            },
          }),
        ]
          .slice(0, verifiedUsage ? 4 : 1)
          .join('\n');
      const files = new Map([
        [dir + '/parent.jsonl', CODEX_TRANSCRIPT],
        [dir + '/child.jsonl', child],
      ]);
      const paths = [...files.keys()];
      if (childFirst) paths.reverse();
      await finalizeSidecar({
        config: baseConfig({ runId: '42', archiveBucket: 'test' }),
        store,
        uploadTranscript,
        discover: (root) => paths.filter((p) => p.startsWith(root)),
        readFile: (p) => files.get(p)!,
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
      });
      expect(uploads.map((u) => [u.object, u.contents])).toEqual(
        expect.arrayContaining([
          ['runs/42/codex/codex-runner-session.jsonl', CODEX_TRANSCRIPT],
          ['runs/42/codex/child.jsonl', child],
        ]),
      );
      expect(uploads).toHaveLength(2);
      const childDoc = upserts.find((doc) => doc.sessionId === 'child');
      expect(childDoc?.parentSessionId).toBe(
        verifiedUsage ? 'codex-runner-session' : undefined,
      );
      expect(childDoc?.codexUsage).toEqual(
        verifiedUsage
          ? { input: 11, cached_input: 2, output: 3, reasoning: 0 }
          : undefined,
      );
      expect(childDoc?.codexReasoningEffort).toBe(
        verifiedUsage ? 'medium' : undefined,
      );
      expect(
        upserts.find((doc) => doc.sessionId === 'codex-runner-session')
          ?.codexUsage?.reasoning,
      ).toBeNull();
      expect(childDoc?.tokens).toEqual(
        verifiedUsage
          ? {
              inputTokens: 9,
              cacheReadTokens: 2,
              outputTokens: 3,
              cacheCreationTokens: 0,
            }
          : undefined,
      );
    },
  );

  it('archives a Codex transcript under the codex/ prefix, not claude-code/ (Bug 1, #645)', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const codexFile =
      '/home/runner/.codex/sessions/2026/07/27/rollout-abc.jsonl';
    const files = { [codexFile]: CODEX_TRANSCRIPT };

    await finalizeSidecar({
      config: baseConfig({
        runId: '42',
        archiveBucket: 'agent-lcars-session-archive',
      }),
      store,
      // Root-scoped (like runner.spec.ts's Codex tests) rather than
      // `() => Object.keys(files)`: this file must only surface under the
      // Codex root, not also get (harmlessly, but confusingly) tried
      // against the Claude root's adapter.
      discover: (rootPath: string) =>
        Object.keys(files).filter((f) => f.startsWith(rootPath)),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads).toEqual([
      {
        projectId: undefined,
        bucket: 'agent-lcars-session-archive',
        object: 'runs/42/codex/codex-runner-session.jsonl',
        contents: CODEX_TRANSCRIPT,
        customTime: expect.any(Date),
      },
    ]);
    expect(upserts[0]).toMatchObject({
      agent: 'codex',
      renderable: true,
      transcriptGcsUri:
        'gs://agent-lcars-session-archive/runs/42/codex/codex-runner-session.jsonl',
    });
  });

  it('archives an Antigravity brain transcript under the antigravity/ prefix while skipping chunks and transcript_full.jsonl', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const brainRoot = '/home/runner/.gemini/antigravity-cli/brain';
    const sessionId = '54a4d726-d9c7-4b8d-9690-57870d145dc4';
    const transcriptFile = `${brainRoot}/${sessionId}/.system_generated/logs/transcript.jsonl`;
    const fullFile = `${brainRoot}/${sessionId}/.system_generated/logs/transcript_full.jsonl`;
    const chunkFile = `${brainRoot}/${sessionId}/.system_generated/logs/chunks/transcript/00000000.jsonl`;
    const antigravityTranscript = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-06T16:36:12.429Z',
      content: '<USER_REQUEST>\nVerify QueueExecutor run\n</USER_REQUEST>',
    });
    const files = {
      [chunkFile]: antigravityTranscript,
      [fullFile]: antigravityTranscript,
      [transcriptFile]: antigravityTranscript,
    };

    await finalizeSidecar({
      config: baseConfig({
        runId: 'work:01M6RVDSR33D74CQ0GGB7Y4DHK/r1',
        antigravityBrainDir: brainRoot,
        archiveBucket: 'agent-lcars-session-archive',
      }),
      store,
      discover: (rootPath: string) =>
        Object.keys(files).filter((f) => f.startsWith(rootPath)),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads).toEqual([
      {
        projectId: undefined,
        bucket: 'agent-lcars-session-archive',
        object: `runs/work:01M6RVDSR33D74CQ0GGB7Y4DHK/r1/antigravity/${sessionId}.jsonl`,
        contents: antigravityTranscript,
        customTime: expect.any(Date),
      },
    ]);
    expect(upserts).toEqual([
      expect.objectContaining({
        sessionId,
        agent: 'antigravity',
        liveness: 'ended',
        renderable: true,
        transcriptGcsUri: `gs://agent-lcars-session-archive/runs/work:01M6RVDSR33D74CQ0GGB7Y4DHK/r1/antigravity/${sessionId}.jsonl`,
      }),
    ]);
  });

  it.each([
    { present: true, readable: true },
    { present: true, readable: false },
    { present: false, readable: true },
  ])(
    'offers an Antigravity run to resume only with its database ($present), even if its transcript is unread (readable: $readable)',
    async ({ present, readable }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-finalize-'));
      try {
        const id = '54a4d726-d9c7-4b8d-9690-57870d145dc4';
        const brainDir = path.join(root, 'brain');
        const transcript = `${brainDir}/${id}/.system_generated/logs/transcript.jsonl`;
        if (present) {
          fs.mkdirSync(path.join(root, 'conversations'));
          const database = new DatabaseSync(
            path.join(root, 'conversations', `${id}.db`),
          );
          database.exec(
            `CREATE TABLE trajectory_meta (cascade_id text); INSERT INTO trajectory_meta VALUES ('${id}')`,
          );
          database.close();
        }
        const { store } = createFakeStore();
        const writes = vi.spyOn(store, 'upsertSession');
        const { uploadTranscript, uploads } = createFakeUploader();
        await finalizeSidecar({
          config: baseConfig({
            runId: 'r1',
            antigravityBrainDir: brainDir,
            archiveBucket: 'bucket',
          }),
          store,
          discover: (rootPath: string) =>
            rootPath === brainDir ? [transcript] : [],
          readFile: () =>
            JSON.stringify(
              readable
                ? {
                    step_index: 0,
                    source: 'USER_EXPLICIT',
                    type: 'USER_INPUT',
                    status: 'DONE',
                    created_at: '2026-11-06T16:36:12.429Z',
                    content: 'Hello',
                  }
                : { format: 'unknown' },
            ),
          resolveGitBranch: async () => undefined,
          resolveGitRepo: async () => undefined,
          uploadTranscript,
        });

        const base = `runs/r1/antigravity/${id}`;
        expect(uploads.map(({ object }) => object)).toEqual(
          present
            ? [`${base}.jsonl`, `${base}.export.json`]
            : [`${base}.jsonl`],
        );
        const write = writes.mock.calls[0]?.[0];
        expect(write?.doc).toMatchObject({
          transcriptGcsUri: `gs://bucket/${base}.jsonl`,
          ...(present && {
            resumeGcsUri: `gs://bucket/${base}.export.json`,
          }),
        });
        expect(write?.transcriptOnly).toBe(readable ? undefined : true);
        expect(write?.clearFields.includes('resumeGcsUri')).toBe(!present);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  async function finalizeOpenCode(
    failure?: 'upload' | 'capture' | 'listing' | 'both',
  ) {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const writes = vi.spyOn(store, 'upsertSession');
    const token = 'hs-test-token-0123456789abcdef';
    const exportsDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'opencode-finalize-'),
    );
    const sessionId = 'ses_1';
    const summaryFile = path.join(exportsDir, 'sessions', sessionId + '.jsonl');
    const raw = {
      info: { id: sessionId, time: { created: 1, updated: 4 }, title: token },
      messages: [
        { type: 'user', text: 'Inspect file', time: { created: 1 } },
        {
          type: 'assistant',
          time: { created: 2 },
          content: [
            {
              type: 'tool',
              id: 'call_1',
              name: 'read',
              state: {
                status: 'completed',
                input: { filePath: 'demo' },
                content: [
                  { type: 'text', text: JSON.stringify({ apiToken: token }) },
                ],
              },
            },
            { type: 'text', text: 'Done' },
          ],
        },
        { type: 'idle', outcome: 'succeeded', time: { created: 4 } },
      ],
    };
    try {
      fs.mkdirSync(path.dirname(summaryFile));
      fs.writeFileSync(
        summaryFile,
        JSON.stringify({ info: raw.info, messages: [] }),
      );
      fs.writeFileSync(
        summaryFile.replace('.jsonl', '.export.json'),
        JSON.stringify(raw),
      );
      await finalizeSidecar({
        config: baseConfig({
          runId: 'r1',
          archiveBucket: 'bucket',
          opencodeExportsDir: exportsDir,
        }),
        store,
        captureOpenCodeExports: (options) =>
          captureOpenCodeExports({
            ...options,
            runOpenCode: () =>
              failure === 'listing'
                ? 'bad'
                : JSON.stringify([
                    { id: sessionId, directory: options.workspaceDir },
                  ]),
            runOpenCodeToFile: (args, output) => {
              const wrong =
                failure === 'capture' && !args.includes('--sanitize');
              fs.writeFileSync(
                output,
                JSON.stringify(
                  wrong ? { ...raw, info: { id: 'ses_other' } } : raw,
                ),
              );
            },
          }),
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript: async (options) => {
          if (
            failure === 'both' ||
            (failure === 'upload' && options.object.endsWith('.export.json'))
          )
            throw new Error('upload failed');
          await uploadTranscript(options);
        },
        secrets: [token],
      });
      expect(JSON.stringify(uploads)).not.toContain(token);
      expect(JSON.stringify(upserts)).not.toMatch(
        /Inspect file|contents|Done|hs-test-token|filePath/,
      );
      return {
        uploads,
        upserts,
        clearFields: writes.mock.calls[0]?.[0].clearFields ?? [],
      };
    } finally {
      fs.rmSync(exportsDir, { recursive: true, force: true });
    }
  }

  it('archives the full redacted OpenCode conversation once for rendering and resume', async () => {
    const { uploads, upserts } = await finalizeOpenCode();
    const object = 'runs/r1/opencode/ses_1.export.json';
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.object).toBe(object);
    expect(upserts).toMatchObject([
      {
        sessionId: 'ses_1',
        agent: 'opencode',
        renderable: true,
        turns: 1,
        toolCallCounts: { read: 1 },
        transcriptGcsUri: 'gs://bucket/' + object,
        resumeGcsUri: 'gs://bucket/' + object,
      },
    ]);
    expect(
      parseTranscriptTimeline(String(uploads[0]?.contents), 'opencode').events,
    ).toMatchObject([
      { kind: 'text', role: 'user', text: 'Inspect file' },
      {
        kind: 'tool_use',
        callId: 'call_1',
        name: 'read',
        inputJson: expect.stringContaining('demo'),
      },
      {
        kind: 'tool_result',
        callId: 'call_1',
        content: JSON.stringify({ apiToken: '[REDACTED]' }),
      },
      { kind: 'text', role: 'assistant', text: 'Done' },
      { kind: 'result' },
    ]);
  });

  it.each(['upload', 'capture'] as const)(
    'falls back to the strict summary on full export %s failure',
    async (failure) => {
      const { uploads, upserts, clearFields } = await finalizeOpenCode(failure);
      expect(clearFields).toContain('resumeGcsUri');
      expect(clearFields).not.toContain('transcriptGcsUri');
      expect(uploads).toHaveLength(1);
      expect(uploads[0]?.object).toBe('runs/r1/opencode/ses_1.jsonl');
      expect(JSON.parse(String(uploads[0]?.contents))).toEqual({
        info: {
          id: 'ses_1',
          directory: '/home/runner/_work/agent-lcars/agent-lcars',
          time: { created: 1, updated: 4 },
        },
        messages: [
          { info: { role: 'user', time: { created: 1 } }, parts: [] },
          {
            info: { role: 'assistant', time: { created: 2 } },
            parts: [{ type: 'tool', tool: 'read' }],
          },
        ],
      });
      expect(upserts[0]).toMatchObject({
        transcriptGcsUri: 'gs://bucket/runs/r1/opencode/ses_1.jsonl',
      });
      expect(upserts[0]).not.toHaveProperty('resumeGcsUri');
    },
  );

  it('clears both previous archive pointers when neither upload succeeds', async () => {
    const { upserts, clearFields } = await finalizeOpenCode('both');
    expect(upserts[0]).not.toHaveProperty('transcriptGcsUri');
    expect(clearFields).toEqual(
      expect.arrayContaining([
        'renderable',
        'transcriptGcsUri',
        'resumeGcsUri',
      ]),
    );
  });

  it('ignores prior OpenCode scratch files when listing fails', async () => {
    expect(await finalizeOpenCode('listing')).toEqual({
      uploads: [],
      upserts: [],
      clearFields: [],
    });
  });

  it('threads config.opencodeLastMessageFile into captureOpenCodeExports (issue #1784)', async () => {
    const { store } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const captureOpenCodeExports = vi.fn(async () => ({
      status: 'ok' as const,
      selected: 0,
      exported: 0,
      failed: 0,
    }));

    await finalizeSidecar({
      config: baseConfig({
        runId: '42',
        opencodeLastMessageFile: '/tmp/runner-temp/opencode-last-message.txt',
      }),
      store,
      captureOpenCodeExports,
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(captureOpenCodeExports).toHaveBeenCalledWith(
      expect.objectContaining({
        lastMessageFile: '/tmp/runner-temp/opencode-last-message.txt',
      }),
    );
  });

  it('threads the LiteLLM-selected OpenCode backend into final capture', async () => {
    const { store } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const captureOpenCodeExports = vi.fn(async () => ({
      status: 'ok' as const,
      selected: 0,
      exported: 0,
      failed: 0,
    }));

    await finalizeSidecar({
      config: baseConfig({
        runId: '42',
        opencodeResolvedModel: 'qwen3.8-flash-next',
      }),
      store,
      captureOpenCodeExports,
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(captureOpenCodeExports).toHaveBeenCalledWith(
      expect.objectContaining({
        resolvedModel: 'qwen3.8-flash-next',
      }),
    );
  });

  it('omits lastMessageFile from captureOpenCodeExports when config has none', async () => {
    const { store } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const captureOpenCodeExports = vi.fn(async () => ({
      status: 'ok' as const,
      selected: 0,
      exported: 0,
      failed: 0,
    }));

    await finalizeSidecar({
      config: baseConfig({ runId: '42' }),
      store,
      captureOpenCodeExports,
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(captureOpenCodeExports).toHaveBeenCalledWith(
      expect.objectContaining({ lastMessageFile: undefined }),
    );
  });

  it('ships the doc without resumeGcsUri when there is no raw export', async () => {
    // Claude and Codex sessions have none, and must be unaffected.
    const { store, upserts } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const files = {
      '/home/runner/.claude/projects/proj/session-e.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-e', '2026-07-19T10:00:00.000Z'),
    };

    await finalizeSidecar({
      config: baseConfig({
        runId: '42',
        archiveBucket: 'agent-lcars-session-archive',
      }),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(upserts[0]).not.toHaveProperty('resumeGcsUri');
  });

  it('reports a zero-session finalize pass loudly instead of shipping nothing silently (Bug 2, #645)', async () => {
    const { store, upserts } = createFakeStore();
    const consoleLogSpy = vi
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const originalGithubActions = process.env['GITHUB_ACTIONS'];

    try {
      process.env['GITHUB_ACTIONS'] = 'true';
      await finalizeSidecar({
        config: baseConfig({ runId: '777' }),
        store,
        discover: () => [],
      });

      expect(upserts).toHaveLength(0);
      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^::warning::.*zero sessions.*777/),
      );
    } finally {
      consoleLogSpy.mockRestore();
      if (originalGithubActions === undefined) {
        delete process.env['GITHUB_ACTIONS'];
      } else {
        process.env['GITHUB_ACTIONS'] = originalGithubActions;
      }
    }
  });

  it('does not warn about a zero-session pass when at least one session shipped', async () => {
    const { store } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const consoleLogSpy = vi
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const originalGithubActions = process.env['GITHUB_ACTIONS'];
    const files = {
      '/home/runner/.claude/projects/proj/session-g.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-g', '2026-07-19T10:00:00.000Z'),
    };

    try {
      process.env['GITHUB_ACTIONS'] = 'true';
      await finalizeSidecar({
        config: baseConfig(),
        store,
        discover: () => Object.keys(files),
        readFile: (p: string) => files[p as keyof typeof files],
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript,
      });

      expect(consoleLogSpy).not.toHaveBeenCalledWith(
        expect.stringMatching(/zero sessions/),
      );
    } finally {
      consoleLogSpy.mockRestore();
      if (originalGithubActions === undefined) {
        delete process.env['GITHUB_ACTIONS'];
      } else {
        process.env['GITHUB_ACTIONS'] = originalGithubActions;
      }
    }
  });

  it('ships the doc without transcriptGcsUri when no bucket is configured', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript, uploads } = createFakeUploader();
    const files = {
      '/home/runner/.claude/projects/proj/session-c.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-c', '2026-07-19T10:00:00.000Z'),
    };

    await finalizeSidecar({
      config: baseConfig(),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(uploads).toHaveLength(0);
    expect(upserts[0]).not.toHaveProperty('transcriptGcsUri');
  });

  it('ships the doc without transcriptGcsUri when the upload fails, rather than dropping it', async () => {
    const { store, upserts } = createFakeStore();
    const uploadTranscript = vi
      .fn()
      .mockRejectedValue(new Error('storage: permission denied'));
    const files = {
      '/home/runner/.claude/projects/proj/session-d.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-d', '2026-07-19T10:00:00.000Z'),
    };

    await expect(
      finalizeSidecar({
        config: baseConfig({
          archiveBucket: 'agent-lcars-session-archive',
        }),
        store,
        discover: () => Object.keys(files),
        readFile: (p: string) => files[p as keyof typeof files],
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript,
      }),
    ).resolves.toBeUndefined();

    expect(upserts).toHaveLength(1);
    expect(upserts[0]).not.toHaveProperty('transcriptGcsUri');
  });

  it('annotates a GitHub Actions ::warning:: when the upload fails and GITHUB_ACTIONS=true, but stays silent otherwise', async () => {
    const { store } = createFakeStore();
    const uploadTranscript = vi
      .fn()
      .mockRejectedValue(new Error('unauthorized_client'));
    const files = {
      '/home/runner/.claude/projects/proj/session-warn.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-warn', '2026-07-19T10:00:00.000Z'),
    };
    const consoleLogSpy = vi
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const originalGithubActions = process.env['GITHUB_ACTIONS'];

    try {
      delete process.env['GITHUB_ACTIONS'];
      await finalizeSidecar({
        config: baseConfig({
          archiveBucket: 'agent-lcars-session-archive',
        }),
        store,
        discover: () => Object.keys(files),
        readFile: (p: string) => files[p as keyof typeof files],
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript,
      });
      expect(consoleLogSpy).not.toHaveBeenCalledWith(
        expect.stringMatching(/^::warning::/),
      );

      process.env['GITHUB_ACTIONS'] = 'true';
      await finalizeSidecar({
        config: baseConfig({
          archiveBucket: 'agent-lcars-session-archive',
        }),
        store,
        discover: () => Object.keys(files),
        readFile: (p: string) => files[p as keyof typeof files],
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript,
      });
      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^::warning::.*unauthorized_client/),
      );
    } finally {
      consoleLogSpy.mockRestore();
      if (originalGithubActions === undefined) {
        delete process.env['GITHUB_ACTIONS'];
      } else {
        process.env['GITHUB_ACTIONS'] = originalGithubActions;
      }
    }
  });

  it('skips a file it fails to read, without throwing or blocking other files', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const files = {
      '/home/runner/.claude/projects/proj/broken.jsonl': ISSUE_AGENT_TRANSCRIPT(
        'broken',
        '2026-07-19T10:00:00.000Z',
      ),
      '/home/runner/.claude/projects/proj/session-e.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-e', '2026-07-19T10:00:00.000Z'),
    };

    await finalizeSidecar({
      config: baseConfig(),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => {
        if (p.includes('broken')) {
          throw new Error('EACCES');
        }
        return files[p as keyof typeof files];
      },
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(upserts).toHaveLength(1);
    expect(upserts[0].sessionId).toBe('session-e');
  });

  it('continues shipping other sessions when the store rejects one upsert', async () => {
    const uploadTranscript = vi.fn(async () => undefined);
    const upserts: SessionDoc[] = [];
    const store: SessionStore = {
      isTranscriptDeleted: async () => false,
      async upsertSession(write: SessionWrite) {
        if (write.doc.sessionId === 'session-fail') {
          throw new Error('unavailable');
        }
        upserts.push(write.doc);
      },
    };
    const files = {
      '/home/runner/.claude/projects/proj/session-fail.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-fail', '2026-07-19T10:00:00.000Z'),
      '/home/runner/.claude/projects/proj/session-ok.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-ok', '2026-07-19T10:00:00.000Z'),
    };

    await expect(
      finalizeSidecar({
        config: baseConfig(),
        store,
        discover: () => Object.keys(files),
        readFile: (p: string) => files[p as keyof typeof files],
        resolveGitBranch: async () => undefined,
        resolveGitRepo: async () => undefined,
        uploadTranscript,
      }),
    ).resolves.toBeUndefined();

    expect(upserts.map((d) => d.sessionId)).toEqual(['session-ok']);
  });

  it('tags upserted docs with the configured repo', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const files = {
      '/home/runner/.claude/projects/proj/session-repo.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-repo', '2026-07-19T10:00:00.000Z'),
    };

    await finalizeSidecar({
      config: baseConfig({
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
      }),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(upserts[0]).toMatchObject({
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
    });
  });

  it('discovers transcripts with no allowlist restriction (any project dir matches)', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    let seenAllowlist: string[] | undefined;
    const files = {
      '/home/runner/.claude/projects/some-unrelated-dir-name/session-f.jsonl':
        ISSUE_AGENT_TRANSCRIPT('session-f', '2026-07-19T10:00:00.000Z'),
    };

    await finalizeSidecar({
      config: baseConfig(),
      store,
      discover: (rootPath: string, allowlist: string[]) => {
        if (rootPath.includes('.claude')) seenAllowlist = allowlist;
        return Object.keys(files);
      },
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
    });

    expect(seenAllowlist).toEqual(['*']);
    expect(upserts).toHaveLength(1);
  });

  it('does nothing (no throw) when discovery finds no transcripts', async () => {
    const { store, upserts } = createFakeStore();

    await expect(
      finalizeSidecar({
        config: baseConfig(),
        store,
        discover: () => [],
      }),
    ).resolves.toBeUndefined();

    expect(upserts).toHaveLength(0);
  });

  it('applies explicit title and status annotations to the final write', async () => {
    const { store, upserts } = createFakeStore();
    const { uploadTranscript } = createFakeUploader();
    const sessionId = 'session-title-ended';
    const files = {
      [`/home/runner/.claude/projects/proj/${sessionId}.jsonl`]: [
        JSON.stringify({
          isSidechain: false,
          type: 'user',
          uuid: `${sessionId}-u1`,
          timestamp: '2026-07-19T10:00:00.000Z',
          sessionId,
          cwd: '/home/runner/work/members/members',
          aiTitle: 'Generated by the runtime',
          message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        }),
      ].join('\n'),
    };

    const seenSessionIds: string[][] = [];
    await finalizeSidecar({
      config: baseConfig({ sessionStateDir: '/state' }),
      store,
      discover: () => Object.keys(files),
      readFile: (p: string) => files[p as keyof typeof files],
      resolveGitBranch: async () => undefined,
      resolveGitRepo: async () => undefined,
      uploadTranscript,
      readSessionStatusOverlay: (_stateDirectory, sessionIds) => {
        seenSessionIds.push([...sessionIds]);
        return {
          available: true,
          annotations: new Map([
            [
              sessionId,
              {
                version: 1,
                sessionId,
                updatedAt: '2026-07-19T10:01:00.000Z',
                status: 'Opened the PR',
              },
            ],
          ]),
        };
      },
      readSessionTitleOverlay: (_stateDirectory, sessionIds) => {
        seenSessionIds.push([...sessionIds]);
        return {
          declared: {
            available: true,
            annotations: new Map([
              [
                sessionId,
                {
                  version: 1,
                  sessionId,
                  updatedAt: '2026-07-19T10:01:00.000Z',
                  title: 'Declared by the agent',
                },
              ],
            ]),
          },
        };
      },
    });

    expect(seenSessionIds).toContainEqual([sessionId]);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      sessionId,
      liveness: 'ended',
      title: 'Declared by the agent',
      status: 'Opened the PR',
    });
  });
});
