import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ArtifactUpsertInput } from '@agent-lcars/work';
import { artifactUpsertInputSchema } from '@agent-lcars/work';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { executeArtifactCommand } from './artifact-command';
import type { ArtifactTransport } from './transport';

/** Behaves like rclone against one bucket: whole folders, exact mirrors. */
function fakeBucket() {
  const objects = new Map<string, string>();
  const key = (remote: string) =>
    remote.replace(/^garage:public-artifacts\/?/u, '');
  const run = async (args: readonly string[]) => {
    const [command, ...rest] = args.slice(2);
    const under = (folder: string) =>
      [...objects.keys()].filter((k) => k.startsWith(`${folder}/`));
    let stdout = '';
    if (command === 'lsf') {
      const remote = key(rest.at(-1)!);
      if (remote === '') {
        const dirs = [...objects.keys()]
          .filter((k) => k.includes('/'))
          .map((k) => `${k.split('/')[0]}/`);
        stdout = [...new Set(dirs)].join('\n');
      } else {
        if (under(remote).length === 0) {
          return { status: 3, stdout: '', stderr: 'directory not found' };
        }
        stdout = under(remote).join('\n');
      }
    } else if (command === 'sync' || command === 'copy') {
      const [source, remote] = [rest.at(-2)!, key(rest.at(-1)!)];
      if (command === 'sync') {
        for (const k of under(remote)) objects.delete(k);
      }
      for (const entry of fs.readdirSync(source, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        const full = path.join(entry.parentPath, entry.name);
        const target = `${remote}/${path.relative(source, full)}`;
        const content = fs.readFileSync(full, 'utf8');
        if (
          rest.includes('--immutable') &&
          (objects.get(target) ?? content) !== content
        ) {
          return { status: 1, stdout: '', stderr: 'immutable file modified' };
        }
        objects.set(target, content);
      }
    } else if (command === 'purge') {
      for (const k of under(key(rest[0]!))) objects.delete(k);
    } else {
      return { status: 1, stdout: '', stderr: `unexpected ${command}` };
    }
    return { status: 0, stdout, stderr: '' };
  };
  return { objects, run };
}

describe('lcars artifact publish public', () => {
  let dir: string;
  let bucket: ReturnType<typeof fakeBucket>;
  let out: string[];
  let err: string[];
  let upserts: ArtifactUpsertInput[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-spec-'));
    const config = path.join(dir, 'home/.config/agent-lcars');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'public-artifacts-rclone.conf'), '');
    bucket = fakeBucket();
    out = [];
    err = [];
    upserts = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = (name: string, content = name) => {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  const lcars = (...argv: string[]) =>
    executeArtifactCommand(argv, {
      env: {},
      homeDir: path.join(dir, 'home'),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      runRclone: bucket.run,
      transport: {
        mode: 'socket',
        upsert: async (input: ArtifactUpsertInput) => {
          upserts.push(artifactUpsertInputSchema.parse(input));
          return { ok: false, error: 'not recorded in this test' };
        },
      } as unknown as ArtifactTransport,
    });

  it('publishes Markdown as a page at the folder URL', async () => {
    const doc = file('r.md', '# Hi\n\n![p](plot.png)\n\n<script>x</script>');
    const code = await lcars(
      'publish',
      'public',
      '--title',
      'Race Plan: 2027!',
      doc,
      file('plot.png'),
    );
    expect(code).toBe(0);
    expect(out).toEqual(['https://pub.jlapenna.net/race-plan-2027/']);
    expect([...bucket.objects.keys()].sort()).toEqual([
      'race-plan-2027/index.html',
      'race-plan-2027/plot.png',
    ]);
    const page = bucket.objects.get('race-plan-2027/index.html')!;
    expect(page).toContain('<title>Race Plan: 2027!</title>');
    expect(page).toContain('<h1>Hi</h1>');
    expect(page).not.toContain('<script>');
    expect(upserts).toMatchObject([
      { uri: 'lcars://artifact/public/race-plan-2027', viewerUrl: out[0] },
    ]);
  });

  it('refuses Markdown whose image was not included', async () => {
    const doc = file('r.md', '![p](plot.png)');
    expect(await lcars('publish', 'public', '--title', 'x', doc)).toBe(1);
    expect(err.join()).toContain('plot.png');
    expect(bucket.objects.size).toBe(0);
  });

  it('prints each file when there is no page', async () => {
    await lcars('publish', 'public', '--name', 'x', file('a b.png'));
    expect(out).toEqual(['https://pub.jlapenna.net/x/a%20b.png']);
  });

  it('replaces a published folder only when told to', async () => {
    await lcars('publish', 'public', '--name', 'x', file('old.html'));
    const next = file('new.png');
    expect(await lcars('publish', 'public', '--name', 'x', next)).toBe(1);
    expect(err.join()).toContain('--replace');
    expect([...bucket.objects.keys()]).toEqual(['x/index.html']);

    await lcars('publish', 'public', '--name', 'x', '--replace', next);
    expect([...bucket.objects.keys()]).toEqual(['x/new.png']);
  });

  it('leaves a name alone when another publisher takes it first', async () => {
    const run = bucket.run;
    bucket.run = async (args) => {
      const result = await run(args);
      if (args[2] === 'lsf') bucket.objects.set('x/index.html', 'theirs');
      return result;
    };
    const mine = file('mine.html');
    expect(await lcars('publish', 'public', '--name', 'x', mine)).toBe(1);
    expect([...bucket.objects]).toEqual([['x/index.html', 'theirs']]);
  });

  it('refuses options it does not know', async () => {
    const [report, payroll] = [file('report.pdf'), file('payroll.csv')];
    expect(
      await lcars(
        'publish',
        'public',
        '--name',
        'x',
        report,
        '--exclude',
        payroll,
      ),
    ).toBe(1);
    for (const rest of [[], ['--title', 'report']]) {
      expect(
        await lcars(
          'publish',
          'public',
          '--title',
          '--dry-run',
          ...rest,
          report,
        ),
      ).toBe(1);
    }
    expect(bucket.objects.size).toBe(0);

    await lcars('publish', 'public', '--name', 'x', report);
    expect(await lcars('unpublish', 'x', '--dry-run')).toBe(1);
    expect(bucket.objects.size).toBe(1);
  });

  it('refuses hidden files and links inside a directory', async () => {
    file('site/index.html');
    const site = path.join(dir, 'site');
    const hidden = file('site/.env', 'SECRET=1');
    expect(await lcars('publish', 'public', '--name', 'x', site)).toBe(1);
    fs.rmSync(hidden);
    fs.symlinkSync(file('private.txt'), path.join(site, 'notes.txt'));
    expect(await lcars('publish', 'public', '--name', 'x', site)).toBe(1);
    expect(bucket.objects.size).toBe(0);
  });

  it('refuses a hidden directory or a link named directly', async () => {
    file('.secrets/key.txt');
    const link = path.join(dir, 'notes.txt');
    fs.symlinkSync(file('private.txt'), link);
    for (const source of [path.join(dir, '.secrets'), link]) {
      expect(await lcars('publish', 'public', '--name', 'x', source)).toBe(1);
    }
    expect(bucket.objects.size).toBe(0);
  });

  it('lists and unpublishes only the named folder', async () => {
    await lcars('publish', 'public', '--name', 'a', file('1.png'));
    await lcars('publish', 'public', '--name', 'ab', file('2.png'));
    out.length = 0;
    await lcars('list', '--public');
    expect(out).toEqual([
      'https://pub.jlapenna.net/a/\nhttps://pub.jlapenna.net/ab/',
    ]);
    expect(await lcars('unpublish', 'https://pub.jlapenna.net/a/1.png')).toBe(
      0,
    );
    expect([...bucket.objects.keys()]).toEqual(['ab/2.png']);
  });

  it.each(['', '.', '..', 'healthz', 'a/b', 'https://pub.jlapenna.net/'])(
    'never unpublishes from an unsafe target %j',
    async (target) => {
      await lcars('publish', 'public', '--name', 'a', file('1.png'));
      expect(await lcars('unpublish', target)).not.toBe(0);
      expect(bucket.objects.size).toBe(1);
    },
  );

  it('records a copy of an original and clears it on unpublish', async () => {
    const uri = 'lcars://artifact/outline/abc';
    const recorded: ArtifactUpsertInput[] = [];
    const recording = (provider: string) =>
      ({
        mode: 'session',
        get: async () => ({
          ok: true,
          artifact: { uri, provider, revision: 3 },
        }),
        upsert: async (input: ArtifactUpsertInput) => {
          recorded.push(artifactUpsertInputSchema.parse(input));
          return { ok: true, canWatch: true, artifact: {} };
        },
      }) as unknown as ArtifactTransport;
    const run = (transport: ArtifactTransport, ...argv: string[]) =>
      executeArtifactCommand(argv, {
        env: {},
        homeDir: path.join(dir, 'home'),
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
        runRclone: bucket.run,
        transport,
      });
    const publish = ['publish', 'public', '--name', 'plan', '--from', uri];
    const source = file('a.txt');

    // Refused before anything becomes public.
    expect(await run(recording('public'), ...publish, source)).toBe(1);
    expect(bucket.objects.size).toBe(0);
    expect(recorded).toEqual([]);

    expect(await run(recording('outline'), ...publish, source)).toBe(0);
    expect(await run(recording('outline'), 'unpublish', 'plan')).toBe(0);
    // A second run finds no folder and still clears the record.
    expect(await run(recording('outline'), 'unpublish', 'plan')).toBe(0);
    expect(bucket.objects.size).toBe(0);
    expect(recorded).toMatchObject([
      {
        copyOf: { uri, revision: 3 },
        viewerUrl: 'https://pub.jlapenna.net/plan/a.txt',
      },
      { uri: 'lcars://artifact/public/plan', unpublished: true },
      { uri: 'lcars://artifact/public/plan', unpublished: true },
    ]);
  });

  it('fails without the credential', async () => {
    fs.rmSync(path.join(dir, 'home'), { recursive: true });
    expect(await lcars('publish', 'public', '--name', 'a', file('1.png'))).toBe(
      1,
    );
    expect(err.join()).toContain('credential not found');
  });
});
