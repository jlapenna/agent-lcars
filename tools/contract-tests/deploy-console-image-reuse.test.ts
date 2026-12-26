import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Workflow {
  jobs: Record<
    string,
    { if?: string; needs?: string | string[]; steps: Step[] }
  >;
}

const read = (name: string) =>
  parse(readFileSync(`.github/workflows/${name}`, 'utf8')) as Workflow;
const deploy = read('deploy-console.yml');
const ci = read('ci.yml');
const build = deploy.jobs.build.steps;
const script = (id: string) =>
  build.find((step) => step.id === id)?.run as string;

const SOURCE = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'image-reuse-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs a step's own script and returns the outputs it wrote. */
function run(id: string, env: Record<string, string> = {}) {
  const output = path.join(dir, 'output');
  writeFileSync(output, '');
  execFileSync('bash', ['-c', script(id)], {
    cwd: dir,
    stdio: 'pipe',
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: 'jlapenna/agent-lcars',
      CI_RUN_ID: '7',
      SOURCE_SHA: SOURCE,
      ARTIFACT_ID: '42',
      ...env,
    },
  });
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  ) as Record<string, string>;
}

/** A `gh` that answers with this body through the real jq filter. */
function fakeGh(body: unknown, status = 0) {
  writeFileSync(path.join(dir, 'body.json'), JSON.stringify(body));
  writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/bash\n[ ${status} = 0 ] || exit ${status}\necho "$2" > "${dir}/route"\njq -r "$4" "${dir}/body.json"\n`,
    { mode: 0o755 },
  );
}

function image(manifest: Record<string, unknown> = {}, tar = 'image') {
  mkdirSync(path.join(dir, '.console-deploy'));
  writeFileSync(path.join(dir, '.console-deploy/console-image.tar'), tar);
  writeFileSync(
    path.join(dir, '.console-deploy/image.json'),
    JSON.stringify({
      commit: SOURCE,
      imageDigest: DIGEST,
      tarSha256: createHash('sha256').update('image').digest('hex'),
      ...manifest,
    }),
  );
}

describe('reusing the Console image CI built', () => {
  it('looks up the newest unexpired image of the source in the triggering run', () => {
    fakeGh({
      artifacts: [
        { id: 5, expired: false },
        { id: 9, expired: false },
        { id: 11, expired: true },
      ],
    });
    expect(run('find')).toEqual({ artifact_id: '9' });
    expect(readFileSync(path.join(dir, 'route'), 'utf8')).toContain(
      `/actions/runs/7/artifacts?name=console-image-${SOURCE}&`,
    );
  });

  it('builds from source when CI left no image or GitHub cannot say', () => {
    fakeGh({ artifacts: [] });
    expect(run('find')).toEqual({ artifact_id: '' });
    fakeGh({}, 1);
    expect(run('find')).toEqual({ artifact_id: '' });
  });

  it('reuses an image that matches its source and checksum', () => {
    image();
    expect(run('reuse')).toMatchObject({
      artifact_id: '42',
      image_digest: DIGEST,
    });
  });

  it.each([
    ['another commit', { commit: 'c'.repeat(40) }, 'image'],
    ['a changed archive', {}, 'tampered'],
    ['a malformed digest', { imageDigest: 'latest' }, 'image'],
  ])('discards an image with %s', (_, manifest, tar) => {
    image(manifest, tar);
    expect(run('reuse')).toEqual({});
    expect(existsSync(path.join(dir, '.console-deploy'))).toBe(false);
  });

  it('discards a download that never arrived', () => {
    expect(run('reuse')).toEqual({});
  });

  it('builds from source unless an image was accepted', () => {
    const after = build.slice(build.findIndex((s) => s.id === 'reuse') + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const step of after)
      expect(step.if).toBe("steps.reuse.outputs.artifact_id == ''");
  });

  it('builds early only on main, outside Verify, under the name deploy reads', () => {
    const early = ci.jobs['console-image'];
    expect(early.if).toBe(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
    expect(ci.jobs.verify.needs).not.toContain('console-image');
    // A push would otherwise select apphosting.yaml's slow Nx build.
    expect(
      early.steps.find((s) => s.run?.includes('build-console-container'))?.run,
    ).toMatch(/^GITHUB_EVENT_NAME=workflow_run node /u);
    const upload = early.steps.find((s) => s.uses?.includes('upload-artifact'));
    expect(upload?.with?.name).toBe('console-image-${{ github.sha }}');
  });
});
