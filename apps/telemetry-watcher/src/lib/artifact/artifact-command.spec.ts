import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  type ArtifactRecord,
  artifactRecordId,
  type ArtifactSummary,
  type ArtifactUpsertInput,
} from '@agent-lcars/work';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type ArtifactCommandDeps,
  executeArtifactCommand,
} from './artifact-command';
import {
  type OutlineCommentRecord,
  parseOutlineAnchor,
  reconstructOutlineFeedback,
} from './feedback';
import { splitBoldAroundInlineCode } from './outline-adapter';
import type { ArtifactTransport } from './transport';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-artifact-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function memoryTransport(initial: ArtifactRecord[] = []): {
  transport: ArtifactTransport;
  records: Map<string, ArtifactRecord>;
} {
  const records = new Map<string, ArtifactRecord>();
  for (const r of initial) records.set(r.id, r);
  return {
    records,
    transport: {
      mode: 'session',
      async upsert(input) {
        const { watch: _watch, ...fields } = input;
        const id = artifactRecordId(input.uri);
        const prev = records.get(id);
        const record: ArtifactRecord = {
          id,
          ...fields,
          usedBy: ['session:pike:s1'],
          revision: prev ? prev.revision + 1 : 1,
          owner: { kind: 'session', host: 'pike', sessionId: 's1' },
          createdAt: prev?.createdAt ?? '2026-12-23T00:00:00.000Z',
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        records.set(id, record);
        const { files: _f, contentSha256: _s, ...summary } = record;
        return {
          ok: true,
          artifact: summary as ArtifactSummary,
          canWatch: true,
        };
      },
      async list() {
        return {
          ok: true,
          artifacts: [...records.values()].map(
            ({ files: _f, contentSha256: _s, ...summary }) =>
              summary as ArtifactSummary,
          ),
        };
      },
      async get(id) {
        return { ok: true, artifact: records.get(id) ?? null };
      },
    },
  };
}

describe('feedback ProseMirror anchor & thread reconstruction', () => {
  it('parses code_inline lcars-anchor tokens and falls back to legacy labels', () => {
    const attId = '11111111-2222-3333-4444-555555555555';
    const anchorJson = JSON.stringify({
      version: 1,
      kind: 'pcb.net',
      label: 'layer F.Cu · net +3V3',
      details: { layer: 'F.Cu', net: '+3V3' },
    });
    const parsed = parseOutlineAnchor(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: `📎 board.kicad_pcb (attachment ${attId}) · layer F.Cu `,
              },
              {
                type: 'text',
                text: `lcars-anchor:${anchorJson}`,
                marks: [{ type: 'code_inline' }],
              },
            ],
          },
        ],
      },
      `📎 board.kicad_pcb (attachment ${attId}) · layer F.Cu`,
    );
    expect(parsed.attachmentId).toBe(attId);
    expect(parsed.anchor).toEqual({
      version: 1,
      kind: 'pcb.net',
      label: 'layer F.Cu · net +3V3',
      details: { layer: 'F.Cu', net: '+3V3' },
    });

    const legacy = parseOutlineAnchor(
      undefined,
      `📎 chart.png (attachment ${attId}) · pixel 120, 44`,
    );
    expect(legacy.anchor).toEqual({
      version: 1,
      kind: 'legacy',
      label: 'pixel 120, 44',
    });
  });

  it('joins out-of-order parentCommentId replies across >100 comments and supports --since and empty cursor', () => {
    const empty = reconstructOutlineFeedback({
      uri: 'lcars://artifact/outline/11111111-2222-3333-4444-555555555555',
      comments: [],
    });
    expect(empty.cursor).toBe('');
    expect(empty.threads).toEqual([]);

    const comments: OutlineCommentRecord[] = [];
    // Put child replies BEFORE their roots to test out-of-order joining
    comments.push({
      id: 'reply-1',
      parentCommentId: 'root-0',
      createdAt: '2026-12-23T01:05:00.000Z',
      createdBy: { name: 'Agent' },
      data: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Fixed!' }] },
        ],
      },
    });
    for (let i = 0; i < 105; i += 1) {
      comments.push({
        id: `root-${i}`,
        createdAt: `2026-12-23T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        createdBy: { name: 'Joe' },
        data: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: `Note ${i}` }],
            },
          ],
        },
      });
    }

    const full = reconstructOutlineFeedback({
      uri: 'lcars://artifact/outline/11111111-2222-3333-4444-555555555555',
      comments,
    });
    expect(full.threads).toHaveLength(105);
    expect(full.threads[0]?.messages).toHaveLength(2);
    expect(full.threads[0]?.messages[1]?.body).toBe('Fixed!');

    const since = reconstructOutlineFeedback({
      uri: 'lcars://artifact/outline/11111111-2222-3333-4444-555555555555',
      comments,
      since: '2026-12-23T01:00:00.000Z|z',
    });
    expect(since.threads).toHaveLength(1);
    expect(since.threads[0]?.id).toBe('root-0');
    expect(since.threads[0]?.messages).toHaveLength(2);
  });
});

describe('lcars artifact CLI commands', () => {
  it('registers custom external domain editor with provider/viewer/displayName and watch', async () => {
    const { transport } = memoryTransport();
    const out: string[] = [];
    const err: string[] = [];
    const watchKey = vi.fn(async () => ({ ok: true }));
    const deps: ArtifactCommandDeps = {
      env: {},
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      transport,
      watchKey,
    };

    const code = await executeArtifactCommand(
      [
        'register',
        'https://x1c.lan.jlapenna.net/jobs/99',
        '--title',
        'Gridfinity bin',
        '--provider',
        'x1c',
        '--viewer',
        'x1c-workshop',
        '--display-name',
        'X1C Workshop',
        '--watch',
        'hook:x1c',
        '--json',
      ],
      deps,
    );
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(watchKey).toHaveBeenCalledWith('hook:x1c');
    const summary = JSON.parse(out[0]!) as ArtifactSummary;
    expect(summary.provider).toBe('x1c');
    expect(summary.viewer).toBe('x1c-workshop');
    expect(summary.displayName).toBe('X1C Workshop');
  });

  it('refuses --replace on Outline when prior revision is missing or human edited without --force-replace', async () => {
    const docId = '11111111-2222-3333-4444-555555555555';
    const { transport } = memoryTransport();
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (String(_url).endsWith('/documents.info')) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              title: 'Spec',
              text: 'Human edited text',
              revision: 4,
              url: `/doc/${docId}`,
            },
          }),
          { status: 200 },
        );
      }
      if (String(_url).endsWith('/documents.update')) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              title: 'Spec',
              text: body.text,
              revision: 5,
              url: `/doc/${docId}`,
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const err: string[] = [];
    const out: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: { OUTLINE_AGENT_API_KEY: 'ol_test' },
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      fetchImpl: fetchMock as unknown as typeof fetch,
      transport,
    };

    const refused = await executeArtifactCommand(
      ['publish', 'outline', '--doc', docId, '--replace', '--summary', 'New'],
      deps,
    );
    expect(refused).toBe(1);
    expect(err.join('\n')).toMatch(/no agent revision recorded/i);

    const forced = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--doc',
        docId,
        '--replace',
        '--force-replace',
        '--summary',
        'New',
        '--no-watch',
      ],
      deps,
    );
    expect(forced).toBe(0);
    expect(out[0]).toContain(docId);
  });

  it('refuses --replace when the owner has only renamed an existing Outline document', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const doc = {
      id,
      url: `/doc/${id}`,
      title: 'Original',
      text: 'Existing prose',
      revision: 1,
    };
    const { transport, records } = memoryTransport();
    const errors: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: { OUTLINE_AGENT_API_KEY: 'test-key' },
      stdout: vi.fn(),
      stderr: (line) => errors.push(line),
      transport,
      fetchImpl: async (input, init) => {
        if (String(input).endsWith('/documents.update')) {
          const { title, text } = JSON.parse(String(init?.body));
          doc.title = title ?? doc.title;
          doc.text = text ?? doc.text;
          doc.revision += 1;
        } else if (!String(input).endsWith('/documents.info')) {
          throw new Error('Unexpected Outline request');
        }
        return Response.json({ data: doc });
      },
    };
    const publish = (...args: string[]) =>
      executeArtifactCommand(
        ['publish', 'outline', '--doc', id, '--no-open', '--no-watch', ...args],
        deps,
      );

    expect(await publish('--title', 'Renamed')).toBe(0);
    expect(doc.title).toBe('Renamed');
    expect(await publish('--replace', '--summary', 'Replacement')).toBe(1);
    expect(errors.join('\n')).toMatch(/no agent revision recorded/i);
    expect(doc.text).toBe('Existing prose');
    const [record] = records.values();
    expect(record?.title).toBe('Renamed');
    expect(record?.contentSha256).toBeUndefined();
    expect(record?.remoteRevision).toBeUndefined();
  });

  it('refuses --replace on a human edit made after a registration with --revision', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const { transport } = memoryTransport();
    const fetchMock = vi.fn(async (_url: string | URL) =>
      Response.json({
        data: { id, title: 'Spec', text: 'Human edited text', revision: 8 },
      }),
    );
    const errors: string[] = [];
    const out: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: { OUTLINE_AGENT_API_KEY: 'test-key' },
      stdout: (line) => out.push(line),
      stderr: (line) => errors.push(line),
      fetchImpl: fetchMock as unknown as typeof fetch,
      transport,
    };

    expect(
      await executeArtifactCommand(
        [
          'register',
          `lcars://artifact/outline/${id}`,
          ...['--title', 'Spec', '--provider', 'outline'],
          ...['--revision', '7', '--no-watch', '--no-open'],
        ],
        deps,
      ),
    ).toBe(0);
    expect(
      await executeArtifactCommand(
        ['publish', 'outline', '--doc', id, '--replace', '--summary', 'New'],
        deps,
      ),
    ).toBe(1);
    expect(errors.join('\n')).toMatch(/human edit conflict/i);
    out.length = 0;
    expect(await executeArtifactCommand(['feedback', id, '--json'], deps)).toBe(
      0,
    );
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      conflictWithLocal: true,
    });
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith('/documents.update'),
      ),
    ).toEqual([]);
  });

  it('routes .pdf attachments through share-viewer with a download fallback link', async () => {
    const dir = makeTempDir();
    const pdfPath = path.join(dir, 'report.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n');

    const docId = '22222222-3333-4444-5555-666666666666';
    const attId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const { transport } = memoryTransport();
    let updatedText = '';
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/collections.list')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'col-1', name: 'Shares' }] }),
          { status: 200 },
        );
      }
      if (target.endsWith('/documents.create')) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              title: 'PDF Smoke',
              text: '',
              revision: 1,
              url: `/doc/${docId}`,
            },
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/attachments.create')) {
        return new Response(
          JSON.stringify({
            data: {
              uploadUrl: 'https://outline.lan.jlapenna.net/upload',
              form: { key: 'k' },
              attachment: {
                id: attId,
                url: `/api/attachments.redirect?id=${attId}`,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (target === 'https://outline.lan.jlapenna.net/upload') {
        return new Response(null, { status: 204 });
      }
      if (target.endsWith('/documents.update')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        updatedText = String(body.text ?? '');
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              title: 'PDF Smoke',
              text: updatedText,
              revision: 2,
              url: `/doc/${docId}`,
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const out: string[] = [];
    const err: string[] = [];
    const openOvisPanel = vi.fn(async () => 'opened' as const);
    const code = await executeArtifactCommand(
      ['publish', 'outline', '--title', 'PDF Smoke', '--no-watch', pdfPath],
      {
        env: { OUTLINE_AGENT_API_KEY: 'ol_test' },
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        fetchImpl: fetchMock as unknown as typeof fetch,
        transport,
        openOvisPanel,
      },
    );
    expect(code).toBe(0);
    // The published document is shown beside the session; stdout stays the URL.
    expect(openOvisPanel).toHaveBeenCalledExactlyOnceWith(out[0]);
    expect(out).toEqual([`https://outline.lan.jlapenna.net/doc/${docId}`]);
    expect(err).toEqual(['Shown beside this session in Ovis.']);
    expect(updatedText).toContain(
      `https://share.lan.jlapenna.net/share-viewer/?doc=${docId}&att=${attId}&name=report.pdf`,
    );
    expect(updatedText).toContain(
      `([download](https://outline.lan.jlapenna.net/api/attachments.redirect?id=${attId}))`,
    );

    // An Outline outside the built-in origins still publishes, but its URL
    // fails §3.3 hygiene for the provider and is never sent to Ovis.
    openOvisPanel.mockClear();
    const staged: string[] = [];
    const stagedCode = await executeArtifactCommand(
      ['publish', 'outline', '--title', 'PDF Smoke', '--no-watch', pdfPath],
      {
        env: {
          OUTLINE_AGENT_API_KEY: 'ol_test',
          OUTLINE_URL: 'https://outline-staging.example.test',
        },
        stdout: (l) => staged.push(l),
        stderr: () => undefined,
        fetchImpl: fetchMock as unknown as typeof fetch,
        transport,
        openOvisPanel,
      },
    );
    expect(stagedCode).toBe(0);
    expect(staged).toEqual([
      `https://outline-staging.example.test/doc/${docId}`,
    ]);
    expect(openOvisPanel).not.toHaveBeenCalled();
  });

  it('shows a registered viewer beside the session in Ovis without changing the result', async () => {
    const register = async (
      extra: readonly string[],
      openOvisPanel: ArtifactCommandDeps['openOvisPanel'],
      target = 'https://x1c.lan.jlapenna.net/jobs/99',
    ) => {
      const { transport } = memoryTransport();
      const out: string[] = [];
      const err: string[] = [];
      const code = await executeArtifactCommand(
        ['register', target, '--title', 'Bin', '--provider', 'x1c', ...extra],
        {
          env: {},
          stdout: (l) => out.push(l),
          stderr: (l) => err.push(l),
          transport,
          openOvisPanel,
        },
      );
      return { code, out, err };
    };

    const opened = vi.fn(async () => 'opened' as const);
    expect(await register([], opened)).toEqual({
      code: 0,
      out: ['https://x1c.lan.jlapenna.net/jobs/99'],
      err: ['Shown beside this session in Ovis.'],
    });
    expect(opened).toHaveBeenCalledExactlyOnceWith(
      'https://x1c.lan.jlapenna.net/jobs/99',
    );

    // An Ovis that does not frame the origin, or none at all, says nothing.
    for (const outcome of ['not-framed', 'unavailable', 'skipped'] as const) {
      expect(await register([], async () => outcome)).toEqual({
        code: 0,
        out: ['https://x1c.lan.jlapenna.net/jobs/99'],
        err: [],
      });
    }
    expect((await register([], async () => 'panels-full')).err).toEqual([
      'Ovis has no free browser panel for this artifact: close one to show it beside the session.',
    ]);

    // Never part of the result: a failing opener leaves the register intact.
    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    expect(await register([], failing)).toMatchObject({ code: 0, err: [] });

    const skipped = vi.fn(async () => 'opened' as const);
    expect((await register(['--no-open'], skipped)).err).toEqual([]);
    expect(skipped).not.toHaveBeenCalled();

    // A viewer that fails URL hygiene is never sent, whatever was stored.
    const presigned = vi.fn(async () => 'opened' as const);
    const { transport: lax } = memoryTransport();
    await executeArtifactCommand(
      [
        'register',
        'https://x1c.lan.jlapenna.net/j',
        '--title',
        'B',
        '--provider',
        'x1c',
      ],
      {
        env: {},
        stdout: () => undefined,
        stderr: () => undefined,
        transport: {
          ...lax,
          async upsert(input) {
            const stored = await lax.upsert(input);
            return stored.ok
              ? {
                  ...stored,
                  artifact: {
                    ...stored.artifact,
                    viewerUrl:
                      'https://x1c.lan.jlapenna.net/j?X-Amz-Signature=abc',
                  },
                }
              : stored;
          },
        },
        openOvisPanel: presigned,
      },
    );
    expect(presigned).not.toHaveBeenCalled();

    // A pointer with no viewer URL has nothing to show.
    const noViewer = vi.fn(async () => 'opened' as const);
    await register([], noViewer, 'lcars://artifact/x1c/job-99');
    expect(noViewer).not.toHaveBeenCalled();
  });

  it('logs sanitized delivered-publish ok/failed outcomes to hook.log when LCARS_HOOK_LOG_SESSION is set', async () => {
    const dir = makeTempDir();
    const home = makeTempDir();
    const pdfPath = path.join(dir, 'secret-client-report.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n');
    const { transport } = memoryTransport();

    const failCode = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--title',
        'Confidential Report',
        '--no-watch',
        pdfPath,
      ],
      {
        env: { LCARS_HOOK_LOG_SESSION: 'sess1234' },
        homeDir: home,
        stdout: () => undefined,
        stderr: () => undefined,
        readSecret: () => undefined,
        transport,
      },
    );
    expect(failCode).toBe(1);

    const logFile = path.join(
      home,
      '.local',
      'state',
      'agent-lcars',
      'hook.log',
    );
    const content = fs.readFileSync(logFile, 'utf8');
    expect(content).toContain(
      'artifact delivered-publish failed session=sess1234 files=1 reason=missing_credential',
    );
    // Privacy contract: never log file paths or document titles in hook.log
    expect(content).not.toContain('secret-client-report.pdf');
    expect(content).not.toContain('Confidential Report');
  });

  it('refuses garage eval-history and caps >32 files in ArtifactRecord without mutating bucket', async () => {
    const dir = makeTempDir();
    const conf = path.join(dir, 'garage-rclone');
    fs.writeFileSync(conf, '[garage]\ntype = s3\n');
    const payloadDir = path.join(dir, 'payload');
    fs.mkdirSync(payloadDir);
    for (let i = 0; i < 35; i += 1) {
      fs.writeFileSync(
        path.join(payloadDir, `f-${String(i).padStart(2, '0')}.txt`),
        `data-${i}`,
      );
    }

    const { transport, records } = memoryTransport();
    const upsert = vi.spyOn(transport, 'upsert');
    const runRclone = vi.fn(async () => ({
      status: 0,
      stdout: '',
      stderr: '',
    }));
    const err: string[] = [];
    const out: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: {},
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      transport,
      runRclone,
    };

    const refused = await executeArtifactCommand(
      [
        'publish',
        'garage',
        '--bucket',
        'eval-history',
        '--prefix',
        'eval/1',
        '--rclone-config',
        conf,
        payloadDir,
      ],
      deps,
    );
    expect(refused).toBe(1);
    expect(err.join('\n')).toContain('repo-eval-history');
    expect(runRclone).not.toHaveBeenCalled();

    const ok = await executeArtifactCommand(
      [
        'publish',
        'garage',
        '--bucket',
        'lcars-job-artifacts',
        '--prefix',
        'nightly/run-1',
        '--rclone-config',
        conf,
        payloadDir,
      ],
      deps,
    );
    expect(ok).toBe(0);
    expect(runRclone).toHaveBeenCalledTimes(1);
    // No synthetic lcars-manifest.json created in payloadDir
    expect(fs.existsSync(path.join(payloadDir, 'lcars-manifest.json'))).toBe(
      false,
    );
    const stored = [...records.values()][0]!;
    expect(stored.totalFiles).toBe(35);
    expect(stored.files).toHaveLength(32);
    // Garage subscribes nobody, so it must not move a watch.
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ watch: false }),
    );
  });

  it('keeps positional files after boolean --watch on publish, warns on failed upsert, and rejects invalid --limit', async () => {
    const dir = makeTempDir();
    const plotFile = path.join(dir, 'plot.png');
    fs.writeFileSync(plotFile, 'PNGDATA');
    const docId = 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb';
    let attachmentUploaded = false;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/collections.list')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'col-1', name: 'Shares' }] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/attachments.create')) {
        attachmentUploaded = true;
        return new Response(
          JSON.stringify({
            data: {
              uploadUrl: 'https://outline.lan.jlapenna.net/upload',
              form: {},
              attachment: {
                id: 'att-1',
                url: '/api/attachments.redirect?id=att-1',
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/upload')) {
        return new Response(null, { status: 204 });
      }
      if (
        url.endsWith('/api/documents.create') ||
        url.endsWith('/api/documents.update')
      ) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              url: `/doc/plot-${docId}`,
              title: 'Plot',
              revision: 1,
              text: 'summary',
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const failingTransport: ArtifactTransport = {
      mode: 'session',
      upsert: async () => ({
        ok: false,
        error: 'HTTP 409 artifact cap reached',
      }),
      list: async () => ({ ok: true, artifacts: [] }),
      get: async () => ({ ok: true, artifact: null }),
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: { OUTLINE_AGENT_API_KEY: 'test-key' },
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      fetchImpl,
      transport: failingTransport,
    };

    const code = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--title',
        'Plot',
        '--summary',
        'Hi',
        '--watch',
        plotFile,
      ],
      deps,
    );
    expect(code).toBe(0);
    expect(attachmentUploaded).toBe(true);
    expect(err.join('\n')).toContain('HTTP 409 artifact cap reached');

    const badLimit = await executeArtifactCommand(
      ['list', '--limit', 'abc'],
      deps,
    );
    expect(badLimit).toBe(2);
  });

  it('does not advance remoteRevision on an empty Outline append so human edits still block --replace', async () => {
    const docId = 'eeeeeeee-ffff-4aaa-8bbb-cccccccccccc';
    let docRevision = 1;
    let docText = 'Agent v1';
    const { transport, records } = memoryTransport();
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/collections.list')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'col-1', name: 'Shares' }] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/documents.create')) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              url: `/doc/rev-${docId}`,
              title: 'Rev test',
              revision: docRevision,
              text: docText,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/documents.info')) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              url: `/doc/rev-${docId}`,
              title: 'Rev test',
              revision: docRevision,
              text: docText,
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: { OUTLINE_AGENT_API_KEY: 'test-key' },
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      fetchImpl,
      transport,
    };

    expect(
      await executeArtifactCommand(
        [
          'publish',
          'outline',
          '--title',
          'Rev test',
          '--summary',
          'Agent v1',
          '--no-watch',
        ],
        deps,
      ),
    ).toBe(0);

    // Human edits doc to revision 2
    docRevision = 2;
    docText = 'Human edited v2';

    // Empty append (--doc with no summary/files) must NOT advance remoteRevision to 2
    expect(
      await executeArtifactCommand(
        ['publish', 'outline', '--doc', docId, '--no-watch'],
        deps,
      ),
    ).toBe(0);
    expect([...records.values()][0]?.remoteRevision).toBe(1);

    // Subsequent --replace must still fail closed on the human edit
    const replaced = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--doc',
        docId,
        '--replace',
        '--summary',
        'Overwrite',
        '--no-watch',
      ],
      deps,
    );
    expect(replaced).toBe(1);
    expect(err.join('\n')).toContain('Human edit conflict');
  });

  it('inlines .md files into the Outline document body instead of uploading them as attachments even with --summary-file and mixed files', async () => {
    const dir = makeTempDir();
    const summaryPath = path.join(dir, 'summary.md');
    const rfcPath = path.join(dir, 'rfc.md');
    const plotPath = path.join(dir, 'diagram.png');
    fs.writeFileSync(summaryPath, 'Please review Section 2.');
    fs.writeFileSync(
      rfcPath,
      '# RFC: Reviewer Personas (`.lcars/reviewers/`)\n\n## 1. Overview\n\nFull inline RFC prose.\n',
    );
    fs.writeFileSync(plotPath, 'PNGDATA');
    const photoPath = path.join(dir, 'photo.jpg');
    fs.writeFileSync(photoPath, 'JPGDATA');
    const dotfilePath = path.join(dir, '.env');
    fs.writeFileSync(dotfilePath, 'EXAMPLE=1');

    const docId = 'abababab-cdcd-4efe-8123-456789abcdef';
    const attId = '99999999-8888-4777-8666-555555555555';
    const { transport, records } = memoryTransport();
    const uploadedNames: string[] = [];
    let currentTitle = '';
    let currentText = '';
    let currentRev = 1;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/upload')) {
        return new Response(null, { status: 204 });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/api/collections.list')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'col-1', name: 'Shares' }] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/attachments.create')) {
        uploadedNames.push(String(body.name));
        return new Response(
          JSON.stringify({
            data: {
              uploadUrl: 'https://outline.lan.jlapenna.net/upload',
              form: {},
              attachment: {
                id: attId,
                url: `/api/attachments.redirect?id=${attId}`,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/documents.create')) {
        currentTitle = String(body.title ?? '');
        currentText = String(body.text ?? '');
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              url: `/doc/rfc-${docId}`,
              title: currentTitle,
              revision: currentRev,
              text: currentText,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/documents.info')) {
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              url: `/doc/rfc-${docId}`,
              title: currentTitle,
              revision: currentRev,
              text: currentText,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/documents.update')) {
        currentRev += 1;
        if (body.title) currentTitle = String(body.title);
        if (body.text !== undefined) {
          currentText = body.append
            ? `${currentText}\n\n${String(body.text)}`
            : String(body.text);
        }
        return new Response(
          JSON.stringify({
            data: {
              id: docId,
              url: `/doc/rfc-${docId}`,
              title: currentTitle,
              revision: currentRev,
              text: currentText,
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: ArtifactCommandDeps = {
      env: { OUTLINE_AGENT_API_KEY: 'test-key' },
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      fetchImpl,
      transport,
    };

    const createCode = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--title',
        'RFC: Reviewer Personas (.lcars/reviewers/)',
        '--summary-file',
        summaryPath,
        '--no-watch',
        '--no-open',
        rfcPath,
        plotPath,
        photoPath,
        dotfilePath,
      ],
      deps,
    );
    expect(createCode).toBe(0);
    expect(err).toEqual([]);
    // Everything but rfc.md, which was inlined, was uploaded as an attachment.
    expect(uploadedNames).toEqual(['diagram.png', 'photo.jpg', '.env']);
    expect(currentText).toContain('Please review Section 2.');
    expect(currentText).toContain('## 1. Overview\n\nFull inline RFC prose.');
    expect(currentText).not.toContain('# RFC: Reviewer Personas');
    expect(currentText).not.toContain('rfc.md');
    expect(currentText).toContain(
      [
        `![diagram.png](https://outline.lan.jlapenna.net/api/attachments.redirect?id=${attId})`,
        '',
        `- [diagram.png](https://share.lan.jlapenna.net/share-viewer/?doc=${docId}&att=${attId}&name=diagram.png) ([download](https://outline.lan.jlapenna.net/api/attachments.redirect?id=${attId}))`,
        '',
        `![photo.jpg](https://outline.lan.jlapenna.net/api/attachments.redirect?id=${attId})`,
        '',
        '- [photo.jpg](',
      ].join('\n'),
    );
    // The viewer reads a dotfile's name as its extension.
    const dotfileViewerUrl = `https://share.lan.jlapenna.net/share-viewer/?doc=${docId}&att=${attId}&name=.env`;
    expect(currentText).toContain(
      `- [.env](${dotfileViewerUrl}) ([download](https://outline.lan.jlapenna.net/api/attachments.redirect?id=${attId}))`,
    );

    const stored = [...records.values()][0]!;
    expect(stored.totalFiles).toBe(3);
    expect(stored.files.map((f) => f.name)).toEqual([
      'diagram.png',
      'photo.jpg',
      '.env',
    ]);
    expect(stored.files[2]!.viewerUrl).toBe(dotfileViewerUrl);

    // --doc --replace with --title and duplicate --summary-file + positional .md
    // updates the title, deduplicates the body, and uploads zero attachments.
    uploadedNames.length = 0;
    const replaceCode = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--doc',
        docId,
        '--replace',
        '--title',
        'Updated RFC Title',
        '--summary-file',
        rfcPath,
        '--no-watch',
        '--no-open',
        rfcPath,
      ],
      deps,
    );
    expect(replaceCode).toBe(0);
    expect(uploadedNames).toEqual([]);
    expect(currentTitle).toBe('Updated RFC Title');
    expect(currentText.match(/Full inline RFC prose\./gu)).toHaveLength(1);

    // Append (--doc without --title) and --force-replace also strip a leading
    // H1 matching the current remote title.
    const appendFile = path.join(dir, 'appendix.md');
    fs.writeFileSync(
      appendFile,
      '# Updated RFC Title\n\n## 2. Appendix\n\nExtra details.\n',
    );
    expect(
      await executeArtifactCommand(
        [
          'publish',
          'outline',
          '--doc',
          docId,
          '--no-watch',
          '--no-open',
          appendFile,
        ],
        deps,
      ),
    ).toBe(0);
    expect(currentText).not.toContain('# Updated RFC Title');
    expect(currentText).toContain('## 2. Appendix\n\nExtra details.');

    // P1 regression: human edits body -> title-only rename (--doc --title with
    // no summary/files) must NOT re-baseline remoteRevision/contentSha256, so a
    // subsequent --replace still detects and refuses the human edit.
    currentRev += 1;
    currentText = 'Human edited prose that agent has not reconciled';
    expect(
      await executeArtifactCommand(
        [
          'publish',
          'outline',
          '--doc',
          docId,
          '--title',
          'Title-Only Rename',
          '--no-watch',
          '--no-open',
        ],
        deps,
      ),
    ).toBe(0);
    expect(currentTitle).toBe('Title-Only Rename');

    const conflictAfterRename = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--doc',
        docId,
        '--replace',
        '--summary',
        'Would clobber human edit',
        '--no-watch',
        '--no-open',
      ],
      deps,
    );
    expect(conflictAfterRename).toBe(1);
    expect(err.join('\n')).toContain('Human edit conflict');
  });

  it('splits bold emphasis around inline code spans using lines from the Reviewer Personas RFC while leaving fenced code blocks untouched', async () => {
    const dir = makeTempDir();
    const rfcPath = path.join(dir, 'reviewer-personas-rfc.md');
    const summaryLine =
      'Summary: **One `{ workId }` Run per triggered role** with **at most 25% of `AGENT_LCARS_REVIEW_ROUNDS_PER_HOUR`**.';
    const rawRfcBody = [
      '# RFC: Repository-Configured Pull Request Reviewer Personas (`.lcars/reviewers/`)',
      '',
      '```yaml',
      '# .lcars/reviewers/prove-it/reviewer.yaml (built-in persona)',
      'version: 1',
      'uses: prove-it',
      'triggers:',
      '  paths:',
      '    - "apps/**"',
      '    - "libs/**"',
      '```',
      '',
      '```markdown',
      'Keep **fenced `code` spans** and `**literal**` untouched inside fences.',
      '```',
      '',
      '~~~markdown',
      'Keep **tilde-fenced `code` spans** untouched too.',
      '~~~',
      '',
      '* **One `{ workId }` Run per triggered role (Author decision, Dec 26, 2026):** Each role (`baseline` plus up to `3` repository personas) executes as its own native `{ workId }` Run.',
      "* **Advisory budget isolation:** `advisory` roles run at `priority: 'background'`, occupy at most **1 active slot fleet-wide**, consume at most **25% of `AGENT_LCARS_REVIEW_ROUNDS_PER_HOUR`**, and shed queued runs.",
      '* **`Round 2+` delta pruning:** Intersects `triggers.paths` with changed files.',
      '1. **Capability-inverted `LCARS_RUN_TOKEN`:** No persona worker token can publish a GitHub `APPROVE` (`pass | block | fail`).',
      '2. **Dual-UID sidecar sandbox (`2 CPU / 6 GiB`):** Roles declaring `execution: workspace` exclude `fitsReviewSlot` (`1 CPU / 2 GiB`).',
      '* **Candidate preview on `.lcars/reviewers/**` PRs:** Active roles always load from `main`.',
      '* **PR 3 (`workspace` Sandbox & `prove-it`):** Dual-UID (`1002`) sidecar execution.',
      '',
      '| Surface / Event | `blocking` Persona (+ `baseline`) | `advisory` Persona (Trial / Shadow) |',
      '| :--- | :--- | :--- |',
      '| **Live GitHub Check Run (`agent-lcars[bot]`)** | `in_progress` -> `success` or `failure` | `in_progress` -> `neutral` |',
      '| **Holds back `agent-lcars-reviewer[bot]` review?** | **Yes** — `APPROVE` waits for all `blocking` roles | **Never** — `APPROVE` publishes immediately |',
      '| **`pr-remediation.ts` & `Protect main` interaction** | `failingHeadChecks()` excludes `agent-lcars[bot]` reviewer Check Runs | Ignored by `pr-remediation.ts` |',
    ].join('\n');
    fs.writeFileSync(rfcPath, rawRfcBody);

    const docId = '12121212-3434-4567-89ab-cdef01234567';
    const { transport } = memoryTransport();
    let submittedText = '';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/api/collections.list')) {
        return Response.json({ data: [{ id: 'col-1', name: 'Shares' }] });
      }
      if (url.endsWith('/api/documents.create')) {
        submittedText = String(body.text ?? '');
        return Response.json({
          data: {
            id: docId,
            url: `/doc/rfc-${docId}`,
            title: String(body.title ?? ''),
            revision: 1,
            text: submittedText,
          },
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const code = await executeArtifactCommand(
      [
        'publish',
        'outline',
        '--title',
        'RFC: Repository-Configured Pull Request Reviewer Personas (.lcars/reviewers/)',
        '--summary',
        summaryLine,
        '--no-watch',
        '--no-open',
        rfcPath,
      ],
      {
        env: { OUTLINE_AGENT_API_KEY: 'test-key' },
        stdout: () => undefined,
        stderr: () => undefined,
        fetchImpl,
        transport,
      },
    );
    expect(code).toBe(0);

    // Summary and body lines split `**...**` cleanly outside every inline code span.
    expect(submittedText).toContain(
      'Summary: **One** `{ workId }` **Run per triggered role** with **at most 25% of** `AGENT_LCARS_REVIEW_ROUNDS_PER_HOUR`.',
    );
    expect(submittedText).toContain(
      '* **One** `{ workId }` **Run per triggered role (Author decision, Dec 26, 2026):** Each role (`baseline` plus up to `3` repository personas) executes as its own native `{ workId }` Run.',
    );
    expect(submittedText).toContain(
      "* **Advisory budget isolation:** `advisory` roles run at `priority: 'background'`, occupy at most **1 active slot fleet-wide**, consume at most **25% of** `AGENT_LCARS_REVIEW_ROUNDS_PER_HOUR`, and shed queued runs.",
    );
    expect(submittedText).toContain(
      '* `Round 2+` **delta pruning:** Intersects `triggers.paths` with changed files.',
    );
    expect(submittedText).toContain(
      '1. **Capability-inverted** `LCARS_RUN_TOKEN`**:** No persona worker token can publish a GitHub `APPROVE` (`pass | block | fail`).',
    );
    expect(submittedText).toContain(
      '2. **Dual-UID sidecar sandbox (**`2 CPU / 6 GiB`**):** Roles declaring `execution: workspace` exclude `fitsReviewSlot` (`1 CPU / 2 GiB`).',
    );
    expect(submittedText).toContain(
      '* **Candidate preview on** `.lcars/reviewers/**` **PRs:** Active roles always load from `main`.',
    );
    expect(submittedText).toContain(
      '* **PR 3 (**`workspace` **Sandbox &** `prove-it`**):** Dual-UID (`1002`) sidecar execution.',
    );
    expect(submittedText).toContain(
      '| **Live GitHub Check Run (**`agent-lcars[bot]`**)** | `in_progress` -> `success` or `failure` | `in_progress` -> `neutral` |',
    );
    expect(submittedText).toContain(
      '| **Holds back** `agent-lcars-reviewer[bot]` **review?** | **Yes** — `APPROVE` waits for all `blocking` roles | **Never** — `APPROVE` publishes immediately |',
    );
    expect(submittedText).toContain(
      '| `pr-remediation.ts` **&** `Protect main` **interaction** | `failingHeadChecks()` excludes `agent-lcars[bot]` reviewer Check Runs | Ignored by `pr-remediation.ts` |',
    );

    // Fenced code blocks (` ``` ` and `~~~`) and globs inside code stay byte-for-byte untouched.
    expect(submittedText).toContain('    - "apps/**"\n    - "libs/**"');
    expect(submittedText).toContain(
      '```markdown\nKeep **fenced `code` spans** and `**literal**` untouched inside fences.\n```',
    );
    expect(submittedText).toContain(
      '~~~markdown\nKeep **tilde-fenced `code` spans** untouched too.\n~~~',
    );

    // Idempotent when re-run on already-normalized prose, and handles links + wrapped lines.
    expect(splitBoldAroundInlineCode(submittedText)).toBe(submittedText);
    expect(
      splitBoldAroundInlineCode(
        '**See [the `prove-it` rubric](https://example.com/apps/**) now**',
      ),
    ).toBe(
      '**See** [**the** `prove-it` **rubric**](https://example.com/apps/**) **now**',
    );
    expect(
      splitBoldAroundInlineCode(
        '- **Prettier-wrapped bold phrase before\n  `someLongIdentifier` in bullet:** details.',
      ),
    ).toBe(
      '- **Prettier-wrapped bold phrase before**\n  `someLongIdentifier` **in bullet:** details.',
    );
  });
});

describe('one record per artifact', () => {
  const docId = '33333333-4444-5555-6666-777777777777';
  const docUrl = `https://outline.lan.jlapenna.net/doc/spec-abc123`;

  async function register(extra: readonly string[], jobOccurrence?: string) {
    const { transport, records } = memoryTransport();
    const upsert = transport.upsert;
    const inputs: ArtifactUpsertInput[] = [];
    const watchKey = vi.fn(async () => ({ ok: true }));
    const code = await executeArtifactCommand(
      ['register', docUrl, '--title', 'Spec', '--no-open', ...extra],
      {
        env: { OUTLINE_AGENT_API_KEY: 'ol_test' },
        stdout: vi.fn(),
        stderr: vi.fn(),
        watchKey,
        fetchImpl: async () => Response.json({ data: { id: docId } }),
        transport: {
          ...transport,
          async upsert(input) {
            inputs.push(input);
            const result = await upsert(input);
            return result.ok
              ? {
                  ...result,
                  artifact: { ...result.artifact, jobOccurrence },
                }
              : result;
          },
        },
      },
    );
    expect(code).toBe(0);
    return { input: inputs[0], watchKey, records };
  }

  it('registers an Outline URL under its document UUID and watches it', async () => {
    const { input, watchKey } = await register(['--provider', 'outline']);
    expect(input?.uri).toBe(`lcars://artifact/outline/${docId}`);
    expect(input?.watch).toBeUndefined();
    expect(watchKey).toHaveBeenCalledWith(`outline:doc:${docId}`);
  });

  it('ignores a comment UUID in the query of a copied Outline link', async () => {
    const info: unknown[] = [];
    const { transport } = memoryTransport();
    const watchKey = vi.fn(async () => ({ ok: true }));
    await executeArtifactCommand(
      [
        'register',
        `${docUrl}?commentId=99999999-4444-5555-6666-777777777777`,
        ...['--provider', 'outline', '--title', 'Spec', '--no-open'],
      ],
      {
        env: { OUTLINE_AGENT_API_KEY: 'ol_test' },
        stdout: vi.fn(),
        stderr: vi.fn(),
        watchKey,
        transport,
        fetchImpl: async (_url, init) => {
          info.push(JSON.parse(String(init?.body)));
          return Response.json({ data: { id: docId } });
        },
      },
    );
    expect(info).toEqual([{ id: 'spec-abc123' }]);
    expect(watchKey).toHaveBeenCalledWith(`outline:doc:${docId}`);
  });

  it('sends --revision as remoteRevision', async () => {
    const { input } = await register([
      '--provider',
      'x1c',
      '--revision',
      '7',
      '--no-watch',
    ]);
    expect(input?.remoteRevision).toBe('7');
  });

  it.each([
    ['--no-watch', ['--no-watch'], undefined],
    ['passive capture', ['--source', 'hook-passive'], undefined],
    ['a repository job', [], 'a'.repeat(64)],
  ])('does not watch for %s', async (_name, extra, job) => {
    const { input, watchKey } = await register(
      ['--provider', 'outline', ...extra],
      job,
    );
    expect(input?.watchKey).toBe(`outline:doc:${docId}`);
    expect(watchKey).not.toHaveBeenCalled();
  });

  it('subscribes a publisher to the key the record already holds', async () => {
    const { transport } = memoryTransport();
    const watchKey = vi.fn(async () => ({ ok: true }));
    const code = await executeArtifactCommand(
      ['publish', 'outline', '--doc', docId, '--title', 'Spec', '--no-open'],
      {
        env: { OUTLINE_AGENT_API_KEY: 'ol_test' },
        stdout: vi.fn(),
        stderr: vi.fn(),
        watchKey,
        fetchImpl: async () =>
          Response.json({
            data: { id: docId, title: 'Spec', text: '', revision: 1 },
          }),
        transport: {
          ...transport,
          async upsert(input) {
            const result = await transport.upsert(input);
            return result.ok
              ? {
                  ...result,
                  artifact: { ...result.artifact, watchKey: 'hook:reviews' },
                }
              : result;
          },
        },
      },
    );
    expect(code).toBe(0);
    expect(watchKey).toHaveBeenCalledWith('hook:reviews');
  });

  it('registers a UUID link under its document without an Outline key', async () => {
    const { transport, records } = memoryTransport();
    const watchKey = vi.fn(async () => ({ ok: true }));
    const code = await executeArtifactCommand(
      [
        'register',
        `https://outline.lan.jlapenna.net/doc/${docId}?commentId=99999999-4444-5555-6666-777777777777`,
        ...['--provider', 'outline', '--title', 'Spec', '--no-open'],
      ],
      {
        // A run with no key, and no operator secret store to read one from.
        env: { LCARS_RUN_ID: 'run-1' },
        stdout: vi.fn(),
        stderr: vi.fn(),
        watchKey,
        transport,
      },
    );
    expect(code).toBe(0);
    expect([...records.values()].map((record) => record.externalId)).toEqual([
      docId,
    ]);
    expect(watchKey).toHaveBeenCalledWith(`outline:doc:${docId}`);
  });

  it('replaces after a handoff unless a human edited since the last agent write', async () => {
    let text = 'Agent text';
    let revision = 3;
    const { transport } = memoryTransport([
      {
        id: artifactRecordId(`lcars://artifact/outline/${docId}`),
        uri: `lcars://artifact/outline/${docId}`,
        provider: 'outline',
        externalId: docId,
        title: 'Spec',
        revision: 1,
        contentSha256: createHash('sha256').update(text).digest('hex'),
        remoteRevision: 3,
        totalFiles: 0,
        files: [],
        owner: { kind: 'work', workId: 'w-earlier' },
        usedBy: ['work:w-earlier'],
        source: 'cli',
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
    ]);
    const replace = () =>
      executeArtifactCommand(
        [
          'publish',
          'outline',
          '--doc',
          docId,
          '--replace',
          '--summary',
          'New',
          '--no-open',
          '--no-watch',
        ],
        {
          env: { OUTLINE_AGENT_API_KEY: 'ol_test' },
          stdout: vi.fn(),
          stderr: vi.fn(),
          transport,
          fetchImpl: async (input, init) => {
            if (String(input).endsWith('/documents.update')) {
              text = JSON.parse(String(init?.body)).text;
              revision += 1;
            }
            return Response.json({
              data: { id: docId, title: 'Spec', text, revision },
            });
          },
        },
      );

    expect(await replace()).toBe(0);
    text = 'A person changed this';
    revision += 1;
    expect(await replace()).toBe(1);
    expect(text).toBe('A person changed this');
  });
});

describe('lcars artifact list --all', () => {
  it('pages the whole list with the operator credentials', async () => {
    const out: string[] = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(JSON.stringify({ artifacts: [], next: 'abc' })),
    );
    const code = await executeArtifactCommand(
      ['list', '--all', '--feedback', 'new', '--public-only', '--json'],
      {
        env: {
          LCARS_API_URL: 'https://lcars.example.net',
          LCARS_API_TOKEN: 'token',
        },
        stdout: (line) => out.push(line),
        stderr: () => undefined,
        fetchImpl,
      },
    );
    expect(code).toBe(0);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      'https://lcars.example.net/api/work/v1/artifacts?feedback=new&public=true&limit=20',
    );
    expect(JSON.parse(out[0] ?? '')).toEqual({ artifacts: [], next: 'abc' });
  });
});
