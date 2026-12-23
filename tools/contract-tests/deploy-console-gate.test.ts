import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  id?: string;
  run?: string;
}
const workflow = parse(
  readFileSync('.github/workflows/deploy-console.yml', 'utf8'),
) as { jobs: { gate: { steps: Step[] } } };
const script = workflow.jobs.gate.steps.find((step) => step.id === 'check')
  ?.run as string;

const SOURCE = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);

// Runs the owning gate script with real curl and jq against a loopback HTTP
// server serving fixed API routes, so the decision and retry are the workflow's own.
async function gate(opts: {
  runConclusion: string;
  verify?: string;
  latest?: string;
  compare?: string;
  /** Answer this many leading API calls with GitHub's transient 502. */
  serverErrors?: number;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-gate-'));
  const repo = 'jlapenna/agent-lcars';
  const routes: Record<string, unknown> = {
    [`/repos/${repo}/actions/runs/7/jobs`]: {
      jobs:
        opts.verify === undefined
          ? []
          : [{ name: 'Verify', conclusion: opts.verify }],
    },
    [`/repos/${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=1`]:
      { workflow_runs: opts.latest ? [{ head_sha: opts.latest }] : [] },
    [`/repos/${repo}/compare/${SOURCE}...${opts.latest}`]: {
      status: opts.compare ?? 'ahead',
    },
  };
  let calls = 0;
  const server = createServer((req, res) => {
    calls += 1;
    if (calls <= (opts.serverErrors ?? 0)) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('Bad Gateway');
      return;
    }
    const route = req.url ?? '';
    if (!(route in routes)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end(`no route ${route}`);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(routes[route]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const output = path.join(dir, 'output');
    writeFileSync(output, '');
    const result = await new Promise<{
      status: number | null;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      execFile(
        'bash',
        ['-c', script],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            GH_TOKEN: 'test-token',
            GITHUB_API_URL: `http://127.0.0.1:${port}`,
            CURL_RETRY_DELAY: '1',
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: repo,
            EVENT_NAME: 'workflow_run',
            RUN_ID: '7',
            RUN_CONCLUSION: opts.runConclusion,
            HEAD_SHA: SOURCE,
          },
        },
        (error, stdout, stderr) => {
          const status =
            error && 'code' in error && typeof error.code === 'number'
              ? error.code
              : error
                ? 1
                : 0;
          resolve({ status, stdout, stderr });
        },
      );
    });
    return {
      status: result.status,
      passed: readFileSync(output, 'utf8').trim(),
      log: result.stdout + result.stderr,
      calls,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('deploy-console Verify gate', () => {
  it('admits a successful Verify', async () => {
    expect(
      await gate({ runConclusion: 'success', verify: 'success' }),
    ).toMatchObject({ status: 0, passed: 'verify_passed=true' });
  });

  it('retries a transient GitHub server error before deciding', async () => {
    expect(
      await gate({
        runConclusion: 'success',
        verify: 'success',
        serverErrors: 2,
      }),
    ).toMatchObject({ status: 0, passed: 'verify_passed=true', calls: 3 });
    // A persistent failure still fails the gate after a bounded retry.
    const down = await gate({
      runConclusion: 'success',
      verify: 'success',
      serverErrors: 99,
    });
    expect(down.status).not.toBe(0);
    expect(down).toMatchObject({ calls: 4, passed: '' });
  }, 15_000);

  it('skips without failing when a newer main CI run superseded the source', async () => {
    const result = await gate({ runConclusion: 'cancelled', latest: NEWER });
    expect(result).toMatchObject({ status: 0, passed: 'verify_passed=false' });
    expect(result.log).toContain('superseded');
  });

  it.each([
    [
      'a failed Verify',
      { runConclusion: 'failure', verify: 'failure', latest: NEWER },
    ],
    [
      'a cancelled run on the main tip',
      { runConclusion: 'cancelled', latest: SOURCE },
    ],
    ['a cancelled run with no newer CI', { runConclusion: 'cancelled' }],
    [
      'a cancelled run whose newest CI is not a descendant',
      { runConclusion: 'cancelled', latest: NEWER, compare: 'diverged' },
    ],
    [
      'a cancelled run whose Verify failed',
      { runConclusion: 'cancelled', verify: 'failure', latest: NEWER },
    ],
  ])('fails the gate for %s', async (_, opts) => {
    const result = await gate(opts);
    expect(result).toMatchObject({ status: 1, passed: 'verify_passed=false' });
    expect(result.log).toContain('::error::Verify did not pass');
  });
});
