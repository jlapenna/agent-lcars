import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MarkResult } from './archive/mark-deleted';
import {
  executeArchivedSessionsCommand,
  executeSessionListCommand,
} from './archived-sessions-command';

const FILES = '/api/work/v1/views/sessions/s1/files';
const TRANSCRIPT = '/api/work/v1/views/sessions/s1/transcript';

let directory: string;
let printed: string;
let errors: string[];
let requests: string[];
let answers: Record<string, () => Response>;
const mark = vi.fn<(id: string) => MarkResult>();

const file = (text: string, bytes = text.length) =>
  new Response(text, { headers: { 'x-lcars-file-bytes': String(bytes) } });

const run = (
  verb: 'show' | 'delete',
  args: string[],
  token = async () => 'token',
) =>
  executeArchivedSessionsCommand(verb, args, {
    origin: 'https://lcars.test',
    token,
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(String(url));
      requests.push(`${init?.method} ${pathname}`);
      return answers[pathname]?.() ?? new Response(null, { status: 404 });
    },
    mark,
    output: new Writable({
      write(chunk, _, done) {
        printed += String(chunk);
        done();
      },
    }),
    err: (line) => errors.push(line),
  });

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archived-sessions-'));
  printed = '';
  errors = [];
  requests = [];
  mark.mockReset().mockReturnValue({ outcome: 'marked' });
  answers = {
    [FILES]: () =>
      Response.json({
        main: 's1.jsonl',
        expiresAt: '2027-03-30T00:00:00.000Z',
        files: [
          { name: 's1.jsonl', bytes: 4 },
          { name: 'tool-results/a b.txt', bytes: 4 },
        ],
      }),
    [`${FILES}/s1.jsonl`]: () => file('main'),
    [`${FILES}/tool-results/a%20b.txt`]: () => file('tool'),
    [TRANSCRIPT]: () => Response.json({ files: 3 }),
  };
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

describe('lcars session list', () => {
  const list = async (args: string[], answer: Response) => {
    const urls: string[] = [];
    const code = await executeSessionListCommand(args, {
      origin: 'https://lcars.test',
      token: async () => 'token',
      fetchImpl: async (url) => {
        urls.push(String(url));
        return answer;
      },
      output: new Writable({
        write(chunk, _, done) {
          printed += String(chunk);
          done();
        },
      }),
      err: (line) => errors.push(line),
    });
    return { code, urls };
  };
  const row = {
    sessionId: 's1',
    lastActivityAt: '2026-12-30T01:00:00.000Z',
    agent: 'codex',
    source: 'cli',
    host: 'pike',
    title: 'Two\nlines\u001b[31m',
    transcript: {
      status: 'available',
      expiresAt: '2027-03-30T01:00:00.000Z',
    },
  };

  it('prints one line for each session and how to continue', async () => {
    const { code, urls } = await list(
      ['--host', 'pike', '--limit', '1'],
      Response.json({
        warnings: ['partial'],
        data: { total: 2, next: 'abc', sessions: [row] },
      }),
    );
    expect(code).toBe(0);
    expect(urls).toEqual([
      'https://lcars.test/api/work/v1/views/sessions?host=pike&limit=1',
    ]);
    expect(printed).toBe(
      's1\t2026-12-30T01:00:00.000Z\tcodex\tpike\t-\tuntil 2027-03-30\tTwo lines [31m\n',
    );
    expect(errors).toEqual([
      'partial',
      '1 of 2 session(s); next page: --cursor abc',
    ]);
  });

  it('repeats why the Console refused a filter', async () => {
    const { code } = await list(
      ['--agent', 'hal'],
      Response.json({ message: 'Agent must be one of' }, { status: 400 }),
    );
    expect(code).toBe(1);
    expect(errors).toEqual(['Agent must be one of']);
  });

  it('refuses an unknown option', async () => {
    const { code, urls } = await list(['--hots', 'pike'], new Response());
    expect(code).toBe(2);
    expect(urls).toEqual([]);
  });
});

describe('lcars session show', () => {
  it('prints the transcript', async () => {
    expect(await run('show', ['s1'])).toBe(0);
    expect(printed).toBe('main');
  });

  it('saves every file privately and replaces none', async () => {
    const output = path.join(directory, 'out');
    expect(await run('show', ['s1', '--output', output])).toBe(0);
    const saved = path.join(output, 'tool-results/a b.txt');
    expect(fs.readFileSync(saved, 'utf8')).toBe('tool');
    expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    expect(await run('show', ['s1', '--output', output])).toBe(1);
    expect(errors.at(-1)).toContain('Already exists');
  });

  it('writes nothing outside the directory', async () => {
    answers[FILES] = () =>
      Response.json({ main: 'x', files: [{ name: '../escape', bytes: 1 }] });
    expect(await run('show', ['s1', '--output', directory])).toBe(1);
    expect(requests).toEqual([`GET ${FILES}`]);
  });

  it('fails on a download that was cut short', async () => {
    answers[`${FILES}/s1.jsonl`] = () => file('mai', 4);
    expect(await run('show', ['s1'])).toBe(1);
    expect(errors).toEqual(['Incomplete download of s1.jsonl: 3 of 4 bytes.']);
  });

  it.each([
    [404, 'never archived, or it expired'],
    [410, 'was deleted'],
    [403, 'sign in as a Console admin'],
  ])('explains HTTP %i', async (status, message) => {
    answers[FILES] = () => new Response(null, { status });
    expect(await run('show', ['s1'])).toBe(1);
    expect(errors[0]).toContain(message);
  });
});

describe('lcars session delete', () => {
  it('marks the entry, then deletes the files', async () => {
    mark.mockImplementation(() => {
      expect(requests).toEqual([]);
      return { outcome: 'marked', sharedCopy: true, children: ['c1', 'c2'] };
    });
    expect(await run('delete', ['s1'])).toBe(0);
    expect(requests).toEqual([`DELETE ${TRANSCRIPT}`]);
    expect(errors[0]).toContain('Deleted 3 archived file(s)');
    expect(errors[1]).toContain('c1 c2');
    expect(errors[2]).toContain('seven days');
  });

  it.each(['unknown', 'not_archived'] as const)(
    'deletes nothing when the outcome is %s',
    async (outcome) => {
      mark.mockReturnValue({ outcome });
      expect(await run('delete', ['s1'])).toBe(1);
      expect(requests).toEqual([]);
      expect(errors[0]).toContain('nothing was changed');
    },
  );

  it('changes nothing without a sign-in', async () => {
    const token = async () => Promise.reject(new Error('set LCARS_TOKEN'));
    expect(await run('delete', ['s1'], token)).toBe(1);
    expect(mark).not.toHaveBeenCalled();
  });

  it('says to run it again when the files remain', async () => {
    answers[TRANSCRIPT] = () => new Response(null, { status: 503 });
    expect(await run('delete', ['s1'])).toBe(1);
    expect(errors[0]).toContain('Run the command again');
  });

  it.each([[[]], [['s1', 's2']], [['../x']], [['s1', '--output', 'd']]])(
    'refuses %j',
    async (args) => {
      expect(await run('delete', args)).toBe(2);
      expect(mark).not.toHaveBeenCalled();
    },
  );
});
