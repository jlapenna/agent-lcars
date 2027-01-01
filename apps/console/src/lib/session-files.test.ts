import { Readable } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readSessionDoc: vi.fn(),
  deleteArchivedSession: vi.fn(),
  deleteSessionPassages: vi.fn(),
  listTranscriptFolder: vi.fn(),
  openTranscriptFile: vi.fn(),
}));
vi.mock('./transcript-index', () => ({
  deleteSessionPassages: mocks.deleteSessionPassages,
}));
vi.mock('./work-sessions', () => ({ readSessionDoc: mocks.readSessionDoc }));
vi.mock('@agent-lcars/telemetry/server', () => ({
  deleteArchivedSession: mocks.deleteArchivedSession,
  listTranscriptFolder: mocks.listTranscriptFolder,
  openTranscriptFile: mocks.openTranscriptFile,
}));
vi.mock('@agent-lcars/util-server', async (original) => ({
  ...(await original<typeof import('@agent-lcars/util-server')>()),
  getProjectId: () => 'p',
}));

import {
  deleteSessionFiles,
  listSessionFiles,
  sessionFileResponse,
} from './session-files';

const HOST = 'gs://p-session-archive/hosts/laforge/claude-code/s1/';
const RUN = 'gs://p-session-archive/runs/o/r#12/r1/claude-code/';

let stored: Record<string, string>;

function archive(folder: string, mainFile: string, resumeGcsUri?: string) {
  mocks.readSessionDoc.mockResolvedValue({
    source: resumeGcsUri ? 'issue-agent' : 'cli',
    transcriptGcsUri: mainFile,
    resumeGcsUri,
    transcriptArchive: {
      status: 'available',
      folder,
      mainFile,
      bytes: 1,
      sourceBytes: 1,
      uploadedAt: '2026-12-30T00:00:00.000Z',
      expiresAt: '2027-03-30T00:00:00.000Z',
    },
  });
}

const get = (id: string, name: string, range?: string) =>
  sessionFileResponse({ admin: true, authenticated: true, id, name, range });

beforeEach(() => {
  vi.clearAllMocks();
  stored = {};
  const file = (uri: string) => ({
    uri,
    bytes: stored[uri]?.length ?? 0,
    contentType: 'application/x-ndjson',
  });
  mocks.listTranscriptFolder.mockImplementation(async (folder: string) =>
    Object.keys(stored)
      .filter((uri) => uri.startsWith(folder))
      .map(file),
  );
  mocks.openTranscriptFile.mockImplementation(async (uri: string) =>
    uri in stored
      ? {
          ...file(uri),
          version: '7',
          open: (range?: { start: number; end: number }) =>
            Readable.from([
              Buffer.from(
                range
                  ? stored[uri]!.slice(range.start, range.end + 1)
                  : stored[uri]!,
              ),
            ]),
        }
      : undefined,
  );
});

describe('session files', () => {
  it('deletes files only once the entry is marked as deleted', async () => {
    mocks.deleteArchivedSession.mockResolvedValue(2);
    mocks.readSessionDoc.mockResolvedValue(undefined);
    expect(await deleteSessionFiles('s1')).toBeUndefined();
    archive(HOST, `${HOST}s1.jsonl`);
    expect(await deleteSessionFiles('s1')).toBeUndefined();
    expect(mocks.deleteArchivedSession).not.toHaveBeenCalled();
    expect(mocks.deleteSessionPassages).not.toHaveBeenCalled();

    mocks.readSessionDoc.mockResolvedValue({
      transcriptArchive: { status: 'deleted' },
    });
    expect(await deleteSessionFiles('s1')).toBe(2);
    expect(mocks.deleteArchivedSession).toHaveBeenCalledWith('s1');
    expect(mocks.deleteSessionPassages).toHaveBeenCalledWith('s1');
  });

  it('lists and streams a host session with its companions', async () => {
    archive(HOST, `${HOST}s1.jsonl`);
    stored = {
      [`${HOST}s1.jsonl`]: 'main',
      [`${HOST}tool-results/a b.txt`]: 'tool',
    };
    expect(await listSessionFiles('s1')).toEqual({
      main: 's1.jsonl',
      uploadedAt: '2026-12-30T00:00:00.000Z',
      expiresAt: '2027-03-30T00:00:00.000Z',
      files: [
        { name: 's1.jsonl', bytes: 4 },
        { name: 'tool-results/a b.txt', bytes: 4 },
      ],
    });
    const response = await get('s1', 'tool-results/a%20b.txt');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('tool');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('x-lcars-file-bytes')).toBe('4');
    expect(response.headers.get('content-length')).toBeNull();
    expect((await get('s1', 'missing.txt')).status).toBe(404);
  });

  it('answers a range of a file', async () => {
    archive(HOST, `${HOST}s1.jsonl`);
    stored = { [`${HOST}s1.jsonl`]: 'transcript' };
    const part = await get('s1', 's1.jsonl', 'bytes=5-99');
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('cript');
    expect(part.headers.get('content-range')).toBe('bytes 5-9/10');
    expect(part.headers.get('x-lcars-file-bytes')).toBe('10');
    expect(part.headers.get('etag')).toBe('"7"');
    expect((await get('s1', 's1.jsonl', 'bytes=10-12')).status).toBe(416);
    for (const ignored of ['bytes=3-1', 'bytes=-4', 'lines=0-1'])
      expect((await get('s1', 's1.jsonl', ignored)).status).toBe(200);
  });

  it("finds a runner's main file beside its folder", async () => {
    archive(`${RUN}s1/`, `${RUN}s1.jsonl`);
    stored = { [`${RUN}s1.jsonl`]: 'main', [`${RUN}s1/tool-results/t`]: 't' };
    expect(
      (await listSessionFiles('s1')).files.map(({ name }) => name),
    ).toEqual(['s1.jsonl', 'tool-results/t']);
    expect(await (await get('s1', 's1.jsonl')).text()).toBe('main');
  });

  it("gives a subagent its own transcript and nothing else of its parent's", async () => {
    const main = `${HOST}subagents/agent-a1.jsonl`;
    archive(HOST, main);
    stored = { [main]: 'child', [`${HOST}s1.jsonl`]: 'parent' };
    const id = 's1--subagent--a1';
    expect(await listSessionFiles(id)).toMatchObject({
      main: 'subagents/agent-a1.jsonl',
      files: [{ name: 'subagents/agent-a1.jsonl', bytes: 5 }],
    });
    expect((await get(id, 'subagents/agent-a1.jsonl')).status).toBe(200);
    expect((await get(id, 's1.jsonl')).status).toBe(404);
  });

  it('finds the transcript of a subagent a runner stored on its own', async () => {
    const id = 's1--subagent--a1';
    archive(`${RUN}${id}/`, `${RUN}subagents/${id}.jsonl`);
    stored = { [`${RUN}subagents/${id}.jsonl`]: 'child' };
    expect((await listSessionFiles(id)).main).toBe(`${id}.jsonl`);
    expect((await get(id, `${id}.jsonl`)).status).toBe(200);
  });

  it("includes a runner's resumable copy, only from its own address", async () => {
    const main = `${RUN}s1.jsonl`;
    const resume = `${RUN}s1.export.json`;
    stored = {
      [main]: 'main',
      [resume]: 'resume',
      [`${RUN}s2.export.json`]: '2',
    };
    archive(`${RUN}s1/`, main, resume);
    expect(
      (await listSessionFiles('s1')).files.map(({ name }) => name),
    ).toEqual(['s1.jsonl', 's1.export.json']);
    expect(await (await get('s1', 's1.export.json')).text()).toBe('resume');
    archive(`${RUN}s1/`, main, `${RUN}s2.export.json`);
    expect((await listSessionFiles('s1')).files).toHaveLength(1);
    expect((await get('s1', 's2.export.json')).status).toBe(404);
    const doc = await mocks.readSessionDoc();
    doc.transcriptArchive.resumeFile = `${RUN}s2.export.json`;
    mocks.readSessionDoc.mockResolvedValue(doc);
    expect((await listSessionFiles('s1')).files).toHaveLength(1);
    expect((await get('s1', 's2.export.json')).status).toBe(404);
  });

  const CHILD = 's1--subagent--a1';
  it.each([
    ['another bucket', 's1', 'gs://other/x/s1/', 'gs://other/x/s1/s1.jsonl'],
    ["another session's folder", 's1', `${RUN}s2/`, `${RUN}s2.jsonl`],
    ["another session's file", 's1', HOST, `${RUN}s2.jsonl`],
    ["another run's file", 's1', HOST, `${RUN}s1.jsonl`],
    [
      'the older bucket',
      's1',
      `${RUN}s1/`,
      'gs://p-session-transcripts/s1.jsonl',
    ],
    ['every run', 'runs', 'gs://p-session-archive/runs/', `${RUN}s1.jsonl`],
    ['a whole run', 'r', 'gs://p-session-archive/runs/r/', `${RUN}s1.jsonl`],
    [
      'a folder inside a session',
      's1',
      `${RUN}s2/codex/s1/`,
      `${RUN}s2/codex/s1.jsonl`,
    ],
    ["an agent's sessions", 'claude-code', RUN, `${RUN}s1.jsonl`],
    [
      "a run's subagents",
      'subagents',
      `${RUN}subagents/`,
      `${RUN}subagents.jsonl`,
    ],
    ['a folder below its own', 's1', `${HOST}s1/`, `${HOST}s1/a.jsonl`],
    ["a subagent's parent", CHILD, HOST, `${HOST}s1.jsonl`],
    ['another subagent', CHILD, HOST, `${HOST}subagents/agent-a2.jsonl`],
  ])('refuses an entry that points at %s', async (_, id, folder, main) => {
    archive(folder, main);
    stored = { [main]: 'private' };
    await expect(listSessionFiles(id)).rejects.toThrow('No archived files');
    for (const name of [
      main.slice(main.lastIndexOf('/') + 1),
      main.slice(folder.length),
    ])
      expect((await get(id, name)).status).toBe(404);
    expect(mocks.openTranscriptFile).not.toHaveBeenCalled();
    expect(mocks.listTranscriptFolder).not.toHaveBeenCalled();
  });

  it('tells deleted, expired, unreadable and unauthorized apart', async () => {
    mocks.readSessionDoc.mockResolvedValue({
      transcriptArchive: { status: 'deleted' },
    });
    expect((await get('s1', 's1.jsonl')).status).toBe(410);
    archive(HOST, `${HOST}s1.jsonl`);
    expect((await get('s1', 's1.jsonl')).status).toBe(404);
    await expect(listSessionFiles('s1')).rejects.toThrow('No archived files');
    mocks.openTranscriptFile.mockRejectedValue(new Error('down'));
    expect((await get('s1', 's1.jsonl')).status).toBe(503);
    mocks.readSessionDoc.mockClear();
    for (const [authenticated, status] of [
      [true, 403],
      [false, 401],
    ] as const)
      expect(
        (
          await sessionFileResponse({
            admin: false,
            authenticated,
            id: 's1',
            name: 's1.jsonl',
          })
        ).status,
      ).toBe(status);
    expect(mocks.readSessionDoc).not.toHaveBeenCalled();
  });
});
