import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import type { SessionAgent, TranscriptArchive } from '@agent-lcars/telemetry';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SessionArchiver } from './archiver';
import type { ArchivedSession } from './entry';
import {
  type ArchiveExclusions,
  checkExclusions,
  readArchiveExclusions,
} from './exclusions';
import { ArchiveLedger } from './ledger';
import type { SessionSource } from './source-session';
import { sessionSources } from './sources';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-30T08:00:00.000Z');
const SECRET = 'sk-secret-value-0123456789';
const ID = '99929eb3-a69d-45aa-a3fa-2c2d34b0f151';
const OTHER = '11129eb3-a69d-45aa-a3fa-2c2d34b0f151';
const CODEX_ID = '01a2b44e-7770-7983-9e98-a483cf47cee6';

let home: string;
let now: number;
let uploads: Map<string, { body: string; customTime: string }>;
let entries: Map<string, TranscriptArchive>;
let recorded: ArchivedSession[];
let exclusions: ArchiveExclusions;
let logs: Record<string, unknown>[];
let uploadError: Error | undefined;
let beforeRecord: () => void;
let ledger: ArchiveLedger;

const ledgerPath = () => path.join(home, 'ledger.json');

function write(file: string, contents: string | Buffer, at = now): string {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  fs.utimesSync(target, at / 1000, at / 1000);
  return target;
}

const line = (at: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({
    type: 'user',
    sessionId: ID,
    uuid: `u-${at}`,
    cwd: '/work/repo',
    timestamp: new Date(at).toISOString(),
    message: { role: 'user', content: `hello ${SECRET}` },
    ...extra,
  })}\n`;

const deletedAmong = (ids: readonly string[]) =>
  ids.filter((id) => entries.get(id)?.status === 'deleted');

const claudeMain = `.claude/projects/p/${ID}.jsonl`;

function archiver(
  options: {
    agents?: SessionAgent[];
    readExclusions?: () => ArchiveExclusions;
    sources?: SessionSource[];
  } = {},
) {
  return new SessionArchiver({
    host: 'laforge',
    bucket: 'b',
    agents: options.agents ?? ['claude-code', 'codex', 'pi'],
    sources: [...sessionSources({}, home), ...(options.sources ?? [])],
    startedAfter: new Date(START),
    stagingDirectory: path.join(home, 'staging'),
    ledger,
    files: {
      upload: async (object, file, customTime) => {
        if (uploadError) throw uploadError;
        uploads.set(object, {
          body: fs.readFileSync(file.path, 'utf8'),
          customTime: customTime.toISOString(),
        });
      },
      remove: async (object) => void uploads.delete(object),
    },
    entries: {
      read: async (id, subagentIds) => ({
        archive: entries.get(id),
        deletedSubagents: deletedAmong(subagentIds),
      }),
      record: async (session) => {
        beforeRecord();
        const { sessionId } = session.summary;
        if (entries.get(sessionId)?.status === 'deleted') return 'deleted';
        entries.set(sessionId, session.archive);
        recorded.push(session);
        return {
          deletedSubagents: deletedAmong(
            session.subagents.map((subagent) => subagent.sessionId),
          ),
        };
      },
    },
    readExclusions: options.readExclusions ?? (() => exclusions),
    loadSecrets: () => [SECRET],
    checkExclusions: (cwds, current) =>
      checkExclusions(cwds, current, home, async () => undefined),
    resolveRepo: async () => ({ owner: 'o', name: 'r' }),
    now: () => now,
    log: (entry) => logs.push(entry),
    signal: new AbortController().signal,
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'archiver-'));
  now = START + 100 * HOUR;
  uploads = new Map();
  entries = new Map();
  recorded = [];
  exclusions = { repos: [], directories: [] };
  logs = [];
  uploadError = undefined;
  beforeRecord = () => undefined;
  ledger = new ArchiveLedger(ledgerPath());
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('SessionArchiver', () => {
  it('uploads a quiet session with its subagents and tool results, without secrets', async () => {
    const quiet = now - 7 * HOUR;
    const body = line(quiet - HOUR) + line(quiet);
    write(claudeMain, body, quiet);
    write(
      `.claude/projects/p/${ID}/subagents/agent-a1.jsonl`,
      line(quiet, { agentId: 'a1', isSidechain: true, cwd: '/work/other' }),
      quiet,
    );
    write(`.claude/projects/p/${ID}/tool-results/t.txt`, `x ${SECRET}`, quiet);

    const status = await archiver().pass();

    const folder = `hosts/laforge/claude-code/${ID}/`;
    expect([...uploads.keys()].sort()).toEqual([
      `${folder}${ID}.jsonl`,
      `${folder}subagents/agent-a1.jsonl`,
      `${folder}tool-results/t.txt`,
    ]);
    expect(uploads.get(`${folder}${ID}.jsonl`)).toEqual({
      body: body.replaceAll(SECRET, '[REDACTED]'),
      customTime: new Date(quiet).toISOString(),
    });
    expect(uploads.get(`${folder}tool-results/t.txt`)?.body).toBe(
      'x [REDACTED]',
    );
    expect(recorded).toEqual([
      {
        summary: expect.objectContaining({
          sessionId: ID,
          host: 'laforge',
          repo: { owner: 'o', name: 'r' },
          startedAt: new Date(quiet - HOUR).toISOString(),
        }),
        archive: expect.objectContaining({
          mainFile: `gs://b/${folder}${ID}.jsonl`,
          folder: `gs://b/${folder}`,
          sourceBytes: Buffer.byteLength(body),
        }),
        subagents: [
          {
            sessionId: `${ID}--subagent--a1`,
            archive: expect.objectContaining({
              mainFile: `gs://b/${folder}subagents/agent-a1.jsonl`,
              folder: `gs://b/${folder}`,
            }),
          },
        ],
      },
    ]);
    expect(status).toEqual({
      state: 'running',
      waitingSince: { 'claude-code': 0, codex: 0, pi: 0 },
      gaps: { 'claude-code': {}, codex: {}, pi: {} },
      lastSuccessAt: now,
    });
    expect(fs.existsSync(path.join(home, 'staging'))).toBe(false);
    expect(JSON.stringify(logs)).not.toContain('hello');
  });

  it('waits for ten quiet minutes, or until a change has waited four hours', async () => {
    write(claudeMain, line(now), now);
    const first = now;
    for (let minutes = 9; minutes < 4 * 60; minutes += 9) {
      now = first + minutes * MINUTE;
      await archiver().pass();
      fs.appendFileSync(path.join(home, claudeMain), line(now));
      fs.utimesSync(path.join(home, claudeMain), now / 1000, now / 1000);
    }
    expect(recorded).toHaveLength(0);
    now = first + 4 * HOUR;
    await archiver().pass();
    expect(recorded).toHaveLength(1);

    now += MINUTE;
    fs.appendFileSync(path.join(home, claudeMain), line(now));
    fs.utimesSync(path.join(home, claudeMain), now / 1000, now / 1000);
    now += 9 * MINUTE;
    await archiver().pass();
    expect(recorded).toHaveLength(1);
    now += MINUTE;
    await archiver().pass();
    expect(recorded).toHaveLength(2);
  });

  it('uploads a session somebody opened at once, and nothing else', async () => {
    write(claudeMain, line(now), now);
    write(`.claude/projects/p/${OTHER}.jsonl`, line(now), now);
    exclusions = { repos: [], directories: ['/work'] };
    await archiver().pass(new Set([ID]));
    expect(recorded).toHaveLength(0);
    exclusions = { repos: [], directories: [] };
    const status = await archiver().pass(new Set([ID]));
    expect(recorded.map(({ summary }) => summary.sessionId)).toEqual([ID]);
    // Only a full pass proves that the archiver keeps up.
    expect(status.lastSuccessAt).toBeUndefined();
  });

  it('dates a copy from before it was read, so later activity is newer', async () => {
    write(claudeMain, line(now), now);
    const asked = now;
    let calls = 0;
    // Read once before the session is staged, and once after.
    const readExclusions = () => {
      if ((calls += 1) === 2) now += 5_000;
      return exclusions;
    };
    await archiver({ readExclusions }).pass(new Set([ID]));
    expect(recorded[0]?.archive.uploadedAt).toBe(new Date(asked).toISOString());
  });

  it('waits longer to send a large session again', () => {
    const session = {
      agent: 'claude-code' as const,
      sessionId: ID,
      main: { path: '/s', name: 's.jsonl', modifiedAt: now },
      companions: [],
      changedAt: now,
      version: 'first',
    };
    ledger.uploaded(session, 30_000_000, now);
    const changed = { ...session, version: 'changed' };
    const stateAfter = (minutes: number) =>
      ledger.look(changed, '', now + minutes * MINUTE).state;
    expect(stateAfter(59)).toBe('waiting');
    expect(stateAfter(60)).toBe('due');
  });

  it('uploads a resumed session again and an unchanged one never', async () => {
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    await archiver().pass();
    // A restarted archiver remembers.
    ledger = new ArchiveLedger(ledgerPath());
    await archiver().pass();
    expect(recorded).toHaveLength(1);

    now += 50 * HOUR;
    write(
      claudeMain,
      line(now - 60 * HOUR) + line(now - 7 * HOUR),
      now - 7 * HOUR,
    );
    await archiver().pass();
    expect(recorded).toHaveLength(2);
    expect(recorded[1]?.archive.expiresAt).toBe(
      new Date(now - 7 * HOUR + 90 * 24 * HOUR).toISOString(),
    );
  });

  it('skips a session that started before the start date, even when resumed', async () => {
    write(
      claudeMain,
      line(START - HOUR) + line(now - 8 * HOUR),
      now - 8 * HOUR,
    );
    const status = await archiver().pass();
    expect(uploads.size).toBe(0);
    expect(status.gaps).toEqual({ 'claude-code': {}, codex: {}, pi: {} });
  });

  it('reads a compressed Codex session and ignores a later compression', async () => {
    const at = now - 8 * HOUR;
    const name = `.codex/sessions/2027/01/03/rollout-2027-01-03T00-00-00-${CODEX_ID}.jsonl`;
    const body = `${JSON.stringify({
      timestamp: new Date(at).toISOString(),
      type: 'session_meta',
      payload: { id: CODEX_ID, cwd: '/work/repo' },
    })}\n`;
    write(name, body, at);
    await archiver().pass();
    fs.rmSync(path.join(home, name));
    write(`${name}.zst`, zstdCompressSync(Buffer.from(body)), at);
    await archiver().pass();
    expect(recorded).toHaveLength(1);

    ledger = new ArchiveLedger(path.join(home, 'lost.json'));
    await archiver().pass();
    expect(recorded).toHaveLength(2);
    expect(
      uploads.get(`hosts/laforge/codex/${CODEX_ID}/${CODEX_ID}.jsonl`)?.body,
    ).toBe(body);
    expect(recorded[1]?.archive.sourceBytes).toBe(Buffer.byteLength(body));
  });

  it('keeps the archived copy when the file has shrunk', async () => {
    write(claudeMain, line(now - 9 * HOUR).repeat(3), now - 9 * HOUR);
    await archiver().pass();
    write(claudeMain, line(now - 9 * HOUR), now - 8 * HOUR);
    const status = await archiver().pass();
    expect(recorded).toHaveLength(1);
    expect(status.gaps['claude-code']).toEqual({ shrunk: 1 });
  });

  it('holds back an excluded session, a subagent directory included, until it is allowed', async () => {
    exclusions = { repos: [], directories: ['/work/other'] };
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    write(
      `.claude/projects/p/${ID}/subagents/agent-a1.jsonl`,
      line(now - 8 * HOUR, { cwd: '/work/other/deep' }),
      now - 8 * HOUR,
    );
    const status = await archiver().pass();
    expect(uploads.size).toBe(0);
    expect(status.gaps['claude-code']).toEqual({ excluded: 1 });

    exclusions = { repos: [], directories: [] };
    await archiver().pass();
    expect(recorded).toHaveLength(1);
  });

  it('checks exclusions by the directory as recorded, and stores it without secrets', async () => {
    const at = now - 8 * HOUR;
    write(claudeMain, line(at, { cwd: `/work/${SECRET}/x` }), at);
    exclusions = { repos: [], directories: [`/work/${SECRET}`] };
    const status = await archiver().pass();
    expect(status.gaps['claude-code']).toEqual({ excluded: 1 });
    expect(uploads.size).toBe(0);
    exclusions = { repos: [], directories: [] };
    await archiver().pass();
    expect(recorded[0]?.summary.cwd).toBe('/work/[REDACTED]/x');
  });

  it('reports failure when the only upload fails beside an excluded session', async () => {
    const at = now - 8 * HOUR;
    write(claudeMain, line(at), at);
    write(
      claudeMain.replace(ID, 'other'),
      line(at, { sessionId: 'other', cwd: '/private' }),
      at,
    );
    exclusions = { repos: [], directories: ['/private'] };
    uploadError = new Error('refused');
    const status = await archiver().pass();
    expect(status.gaps['claude-code']).toEqual({ excluded: 1 });
    expect(status.state).toBe('failed');
  });

  it('applies an exclusion made while the session was being read', async () => {
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    let reads = 0;
    await archiver({
      readExclusions: () => ({
        repos: [],
        directories: reads++ === 0 ? [] : ['/work'],
      }),
    }).pass();
    expect(uploads.size).toBe(0);
  });

  it('uploads nothing while the exclusions are damaged', async () => {
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    const file = write('exclusions.json', '{"version":1,"repos":"secret"}');
    const status = await archiver({
      readExclusions: () => readArchiveExclusions(file),
    }).pass();
    expect(status.state).toBe('failed');
    expect(uploads.size).toBe(0);
    expect(logs).toEqual([
      expect.objectContaining({ reason: 'archive exclusions are damaged' }),
    ]);
  });

  it('never uploads a deleted transcript again', async () => {
    entries.set(ID, { status: 'deleted' });
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    await archiver().pass();
    entries.clear();
    write(claudeMain, line(now - 8 * HOUR).repeat(2), now - 7 * HOUR);
    await archiver().pass();
    expect(uploads.size).toBe(0);
  });

  it('removes its own upload when the transcript is deleted meanwhile', async () => {
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    beforeRecord = () => {
      expect(uploads.size).toBe(1);
      entries.set(ID, { status: 'deleted' });
    };
    await archiver().pass();
    expect(uploads.size).toBe(0);
  });

  it('leaves out a subagent whose own transcript was deleted, before or during the upload', async () => {
    const at = now - 8 * HOUR;
    write(claudeMain, line(at), at);
    const folder = `.claude/projects/p/${ID}/subagents`;
    for (const name of ['a1', 'a2', 'a22']) {
      write(`${folder}/agent-${name}.jsonl`, line(at), at);
      write(`${folder}/agent-${name}.meta.json`, '{}', at);
    }
    write(`${folder}/model-calls/calls.jsonl.record`, line(at), at);
    entries.set(`${ID}--subagent--a1`, { status: 'deleted' });
    beforeRecord = () => {
      entries.set(`${ID}--subagent--a2`, { status: 'deleted' });
    };
    await archiver().pass();
    expect([...uploads.keys()].map((name) => path.basename(name))).toEqual(
      expect.arrayContaining([
        `${ID}.jsonl`,
        'agent-a22.jsonl',
        'agent-a22.meta.json',
      ]),
    );
    expect(uploads.size).toBe(3);
  });

  it('reports failed uploads, keeps waiting, and recovers', async () => {
    const at = now - 8 * HOUR;
    write(claudeMain, line(at), at);
    uploadError = new Error('403 denied');
    const failed = await archiver().pass();
    expect(failed.state).toBe('failed');
    expect(failed.lastSuccessAt).toBeUndefined();
    expect(failed.waitingSince['claude-code']).toBe(at);
    expect(logs[0]).toMatchObject({
      outcome: 'failed',
      reason: 'upload: 403 denied',
    });
    uploadError = undefined;
    expect((await archiver().pass()).state).toBe('running');
    expect(uploads.size).toBe(1);
  });

  it('archives a session it cannot parse, and reports damaged files as gaps', async () => {
    const at = now - 8 * HOUR;
    write(claudeMain, 'not json\n', at);
    write(
      `.codex/sessions/rollout-x-${CODEX_ID}.jsonl.zst`,
      Buffer.from('damaged'),
      at,
    );
    const status = await archiver().pass();
    expect(recorded.map(({ summary }) => summary)).toEqual([
      expect.objectContaining({
        sessionId: ID,
        turns: 0,
        lastActivityAt: new Date(at).toISOString(),
      }),
    ]);
    expect(status.gaps.codex).toEqual({ unreadable: 1 });
  });

  it('lets a session written out again shrink to half, and no further', async () => {
    let body = line(now).repeat(10);
    const file = path.join(home, 'store');
    const main = { path: file, name: 's1.jsonl', modifiedAt: 0 };
    const pass = () => {
      const changedAt = now - 8 * HOUR;
      return archiver({
        agents: ['openclaw'],
        sources: [
          {
            agent: 'openclaw',
            list: () => [
              {
                agent: 'openclaw',
                sessionId: 's1',
                main,
                companions: [],
                changedAt,
                version: String(body.length),
                capture: async (directory) => {
                  const written = path.join(directory, 's1.jsonl');
                  fs.writeFileSync(written, body);
                  return { main: { ...main, path: written }, companions: [] };
                },
              },
            ],
          },
        ],
      }).pass();
    };
    await pass();
    body = line(now).repeat(6);
    await pass();
    expect(recorded).toHaveLength(2);
    body = line(now).repeat(2);
    expect((await pass()).gaps['openclaw']).toEqual({ shrunk: 1 });
    expect(recorded).toHaveLength(2);
  });

  it('uploads the other agents when one list cannot be read, and says so', async () => {
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    write('.openclaw/agents/main/agent/openclaw-agent.sqlite', 'damaged');
    const status = await archiver({
      agents: ['openclaw', 'claude-code'],
    }).pass();
    expect(status.state).toBe('failed');
    expect(uploads.size).toBe(1);
    expect(logs[0]).toMatchObject({ agent: 'openclaw', level: 'error' });
  });

  it('looks only at agents that may upload', async () => {
    write(claudeMain, line(now - 8 * HOUR), now - 8 * HOUR);
    const status = await archiver({ agents: ['codex'] }).pass();
    expect(uploads.size).toBe(0);
    expect(status.waitingSince).toEqual({ codex: 0 });
  });
});
