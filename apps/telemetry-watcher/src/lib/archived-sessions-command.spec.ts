import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MarkResult } from './archive/mark-deleted';
import {
  executeArchivedSessionsCommand,
  executeSessionListCommand,
  executeSessionSearchCommand,
} from './archived-sessions-command';

const FILES = '/api/work/v1/views/sessions/s1/files';
const TRANSCRIPT = '/api/work/v1/views/sessions/s1/transcript';

let directory: string;
let printed: string;
let clock = 0;
let whileAsleep: () => void = () => undefined;
let errors: string[];
let requests: string[];
let answers: Record<string, (range: string) => Response>;
const mark = vi.fn<(id: string) => MarkResult>();

const file = (text: string, bytes = text.length) =>
  new Response(text, { headers: { 'x-lcars-file-bytes': String(bytes) } });

const run = (
  verb: 'show' | 'delete',
  args: string[],
  token: (signal?: AbortSignal) => Promise<string> = async () => 'token',
) =>
  executeArchivedSessionsCommand(verb, args, {
    origin: 'https://lcars.test',
    token,
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(String(url));
      requests.push(`${init?.method} ${pathname}`);
      const range = new Headers(init?.headers).get('range') ?? '';
      return answers[pathname]?.(range) ?? new Response(null, { status: 404 });
    },
    mark,
    output: new Writable({
      write(chunk, _, done) {
        printed += String(chunk);
        done();
      },
    }),
    err: (line) => errors.push(line),
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
      whileAsleep();
    },
  });

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archived-sessions-'));
  printed = '';
  clock = 0;
  whileAsleep = () => undefined;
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
    [TRANSCRIPT]: () =>
      mark.mock.calls.length > 0
        ? Response.json({ files: 3 })
        : new Response(null, { status: 409 }),
  };
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

describe('lcars session show, asking for the latest', () => {
  const listed = (uploadedAt: string) => () =>
    Response.json({
      main: 's1.jsonl',
      uploadedAt,
      files: [{ name: 's1.jsonl', bytes: 4 }],
    });

  it('waits for the new copy', async () => {
    answers[TRANSCRIPT] = () =>
      Response.json({ host: 'pike', uploadedAt: 'old' });
    answers[FILES] = listed('old');
    whileAsleep = () => {
      if (clock >= 9_000) answers[FILES] = listed('new');
    };
    expect(await run('show', ['s1'])).toBe(0);
    expect(clock).toBe(9_000);
    expect(printed).toBe('main');
    expect(errors).toEqual(['Asked pike for the latest transcript…']);
  });

  it('gives up on a slow Console after the same minute', async () => {
    const minute = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(minute.signal);
    answers[TRANSCRIPT] = () =>
      Response.json({ host: 'pike', uploadedAt: 'old' });
    let polls = 0;
    answers[FILES] = () => {
      if ((polls += 1) > 1) return listed('old')();
      minute.abort();
      throw minute.signal.reason;
    };
    expect(await run('show', ['s1'])).toBe(0);
    timeout.mockRestore();
    expect(polls).toBe(2);
    expect(printed).toBe('main');
    expect(errors.at(-1)).toContain('may be out of date');
  });

  it('gives up on a stalled sign-in after the same minute', async () => {
    const minute = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(minute.signal);
    answers[FILES] = listed('old');
    let calls = 0;
    const token = async (signal?: AbortSignal) => {
      if ((calls += 1) > 1) return 'token';
      minute.abort();
      signal?.throwIfAborted();
      return new Promise<string>(() => undefined);
    };
    expect(await run('show', ['s1'], token)).toBe(0);
    timeout.mockRestore();
    expect(printed).toBe('main');
    expect(requests).not.toContain(`POST ${TRANSCRIPT}`);
  });

  it('starts no further poll sign-in when the last sleep exhausts the minute', async () => {
    answers[TRANSCRIPT] = () => {
      clock += 56_000;
      return Response.json({ host: 'pike', uploadedAt: 'old' });
    };
    answers[FILES] = listed('old');
    const signals: (AbortSignal | undefined)[] = [];
    const token = async (signal?: AbortSignal) => {
      signals.push(signal);
      return 'token';
    };

    expect(await run('show', ['s1'], token)).toBe(0);
    expect(clock).toBe(60_000);
    // One poll fits before the deadline. Only the fallback listing and
    // download should sign in after the final sleep.
    expect(signals).toHaveLength(4);
    const [post, poll, listing, download] = signals;
    expect(post).toBeDefined();
    expect(poll).toBe(post);
    expect(listing).not.toBe(post);
    expect(download).not.toBe(post);
    expect(printed).toBe('main');
  });

  it('shows the old copy when the host does not answer', async () => {
    answers[TRANSCRIPT] = () =>
      Response.json({ host: 'pike', uploadedAt: 'old' });
    answers[FILES] = listed('old');
    expect(await run('show', ['s1'])).toBe(0);
    expect(clock).toBe(60_000);
    expect(printed).toBe('main');
    expect(errors.at(-1)).toContain('may be out of date');
  });
});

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
  it('refuses an existing output directory with a symlinked subdirectory', async () => {
    const output = path.join(directory, 'out');
    const outside = path.join(directory, 'outside');
    fs.mkdirSync(output);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(output, 'tool-results'), 'dir');

    const result = await run('show', ['s1', '--output', output]);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(output)).toEqual(['tool-results']);
    expect(result).toBe(1);
  });

  it('discards the entire export when a companion file is cut short', async () => {
    answers[`${FILES}/tool-results/a%20b.txt`] = () => file('too', 4);
    const output = path.join(directory, 'out');
    expect(await run('show', ['s1', '--output', output])).toBe(1);
    expect(errors[0]).toContain('3 of 4 bytes');
    expect(fs.readdirSync(directory)).toEqual([]);
  });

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

  it('leaves nothing behind when a file fails', async () => {
    answers[`${FILES}/tool-results/a%20b.txt`] = () =>
      new Response(null, { status: 503 });
    const output = path.join(directory, 'out');
    expect(await run('show', ['s1', '--output', output])).toBe(1);
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  const inParts = (content: Buffer, version: (start: number) => string) => {
    answers[`${FILES}/s1.jsonl`] = (range) => {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
      return new Response(content.subarray(Number(start), Number(end) + 1), {
        status: 206,
        headers: {
          etag: version(Number(start)),
          'x-lcars-file-bytes': String(content.length),
        },
      });
    };
  };

  it('fetches a large file in parts', async () => {
    const content = Buffer.alloc(33 * 1024 * 1024, 'abc');
    inParts(content, () => '"1"');
    expect(await run('show', ['s1'])).toBe(0);
    expect(printed === content.toString()).toBe(true);
    expect(requests).toHaveLength(2 + 3);
  });

  it('never joins parts of two versions', async () => {
    inParts(Buffer.alloc(17 * 1024 * 1024), (start) => `"${start}"`);
    expect(await run('show', ['s1'])).toBe(1);
    expect(errors[0]).toContain('replaced during the download');
  });

  it('writes nothing outside the directory', async () => {
    answers[FILES] = () =>
      Response.json({ main: 'x', files: [{ name: '../escape', bytes: 1 }] });
    const output = path.join(directory, 'out');
    expect(await run('show', ['s1', '--output', output])).toBe(1);
    expect(requests).toEqual([`POST ${TRANSCRIPT}`, `GET ${FILES}`]);
    expect(fs.readdirSync(directory)).toEqual([]);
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
      expect(requests).toEqual([`DELETE ${TRANSCRIPT}`]);
      return {
        outcome: 'marked',
        sharedCopy: true,
        children: ['c1', 'c2'],
        notArchived: ['s1--subagent--old'],
      };
    });
    expect(await run('delete', ['s1'])).toBe(0);
    expect(requests).toHaveLength(2);
    expect(errors[0]).toContain('Deleted 3 archived file(s)');
    expect(errors[1]).toContain('c1 c2');
    expect(errors[2]).toContain('s1--subagent--old');
    expect(errors[3]).toContain('seven days');
  });

  it.each(['unknown', 'not_archived'] as const)(
    'deletes nothing when the outcome is %s',
    async (outcome) => {
      mark.mockReturnValue({ outcome });
      expect(await run('delete', ['s1'])).toBe(1);
      expect(requests).toHaveLength(1);
      expect(errors[0]).toContain('nothing was changed');
    },
  );

  it('changes nothing without a sign-in', async () => {
    const token = async () => Promise.reject(new Error('set LCARS_TOKEN'));
    expect(await run('delete', ['s1'], token)).toBe(1);
    expect(mark).not.toHaveBeenCalled();
  });

  it('changes nothing without the right to delete', async () => {
    answers[TRANSCRIPT] = () => new Response(null, { status: 403 });
    expect(await run('delete', ['s1'])).toBe(1);
    expect(errors[0]).toContain('work.operator');
    expect(mark).not.toHaveBeenCalled();
  });

  it('counts the files that a repeated run deletes', async () => {
    const counts = [2, 0];
    answers[TRANSCRIPT] = () => Response.json({ files: counts.shift() });
    expect(await run('delete', ['s1'])).toBe(0);
    expect(errors[0]).toContain('Deleted 2 archived file(s)');
  });

  it('says to run it again when the files remain', async () => {
    answers[TRANSCRIPT] = () =>
      new Response(null, { status: mark.mock.calls.length > 0 ? 503 : 409 });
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

describe('lcars session search', () => {
  const search = async (args: string[], answer?: unknown, status = 200) => {
    const urls: string[] = [];
    const code = await executeSessionSearchCommand(args, {
      origin: 'https://lcars.test',
      token: async () => 'token',
      fetchImpl: async (url) => {
        urls.push(String(url));
        return Response.json(answer, { status });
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

  it('prints each session with its passages', async () => {
    const { code, urls } = await search(
      ['"no space"', 'left', '--kind', 'error', '--days', '7'],
      {
        warnings: [],
        data: {
          sessions: [
            {
              sessionId: 's1',
              lastActivityAt: '2026-12-30T01:00:00.000Z',
              agent: 'codex',
              source: 'cli',
              host: 'pike',
              title: 'Title',
              passages: [
                {
                  kind: 'error',
                  tool: 'Bash',
                  at: '2026-12-30T00:00:00Z',
                  subagent: true,
                  excerpt: 'tar:\n\u001b[31mno space  left',
                },
              ],
            },
          ],
        },
      },
    );
    expect(code).toBe(0);
    expect(urls).toEqual([
      'https://lcars.test/api/work/v1/views/transcript-search?q=%22no+space%22+left&days=7&kind=error',
    ]);
    expect(printed).toBe(
      's1\t2026-12-30T01:00:00.000Z\tcodex\tpike\t-\tTitle\n' +
        '  2026-12-30T00:00:00Z subagent error Bash: tar: [31mno space left\n',
    );
  });

  it('needs words, and shows why the Console refused', async () => {
    expect(await search(['--days', '7'])).toEqual({ code: 2, urls: [] });
    const { code } = await search(['x'], { message: 'Search fewer days' }, 400);
    expect(code).toBe(1);
    expect(errors.at(-1)).toBe('Search fewer days');
  });
});
