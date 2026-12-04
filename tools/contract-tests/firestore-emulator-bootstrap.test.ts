import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const gate = path.join(repoRoot, 'tools/firestore-emulator-gate.mjs');
const projectJson = path.join(repoRoot, 'libs/orchestrator/project.json');
const ciWorkflow = path.join(repoRoot, '.github/workflows/ci.yml');

const JAR_NAME = 'cloud-firestore-emulator-v9.9.9-test.jar';

let scratch: string;

// Stands in for `firebase setup:emulators:firestore`: fails the first
// SETUP_FAIL_FIRST calls (counted in SETUP_COUNTER) the way a cold-cache
// download blip does, then writes the jar into Firebase's cache.
function writeSetupStub(name: string) {
  const stub = path.join(scratch, name);
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env bash
set -uo pipefail
count=$(( $(cat "$SETUP_COUNTER" 2>/dev/null || echo 0) + 1 ))
printf '%s' "$count" > "$SETUP_COUNTER"
if [ "$count" -le "\${SETUP_FAIL_FIRST:-0}" ]; then
  echo 'Error: Failed to make request to https://storage.googleapis.com/emulator.jar?token=abc'
  exit 1
fi
mkdir -p "$FIREBASE_EMULATORS_PATH"
printf jar > "$FIREBASE_EMULATORS_PATH/${JAR_NAME}"
`,
  );
  return `bash ${stub}`;
}

function setupCalls(counter: string) {
  return fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
}

function writeStub(name: string) {
  const stub = path.join(scratch, name);
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env bash
set -uo pipefail
printf '%s\\n' '' ' RUN  vitest 1.0' '\${STUB_EVIDENCE:-}'
if [ -n "\${STUB_SENTINEL:-}" ]; then printf ran > "\$STUB_SENTINEL"; fi
if [ -n "\${STUB_NOISE:-}" ]; then for i in \$(seq 1 200); do printf 'emulator noise %s\\n' "\$i"; done; fi
if [ -n "\${STUB_SECRET:-}" ]; then printf 'Authorization: Bearer %s\\n' "\$STUB_SECRET"; printf 'token=%s\\n' "\$STUB_SECRET"; fi
exit "\${STUB_EXIT:-0}"
`,
  );
  return `bash ${stub}`;
}

function runGate(
  args: string[],
  env: Record<string, string>,
): Promise<{
  status: number;
  stdout: string;
  stderr: string;
  combined: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [gate, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        FIRESTORE_EMULATOR_VERSION: '',
        FIRESTORE_GATE_DOWNLOAD_ATTEMPTS: '3',
        FIRESTORE_GATE_RETRY_DELAY_MS: '0',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('gate timed out'));
    }, 60_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({
        status: status ?? -1,
        stdout,
        stderr,
        combined: `${stdout}\n${stderr}`,
      });
    });
  });
}

function fixture(name: string, failFirst = 0) {
  const cacheDir = path.join(scratch, `cache-${name}`);
  const infoPath = path.join(scratch, `declaration-${name}.json`);
  const counter = path.join(scratch, `setup-calls-${name}`);
  fs.writeFileSync(
    infoPath,
    JSON.stringify({
      firestore: {
        version: '9.9.9-test',
        downloadPathRelativeToCacheDir: JAR_NAME,
      },
    }),
  );
  return {
    jar: path.join(cacheDir, JAR_NAME),
    calls: () => setupCalls(counter),
    env: {
      FIRESTORE_GATE_INFO_JSON: infoPath,
      FIREBASE_EMULATORS_PATH: cacheDir,
      FIRESTORE_GATE_SETUP_CMD: writeSetupStub(`setup-${name}.sh`),
      SETUP_COUNTER: counter,
      SETUP_FAIL_FIRST: String(failFirst),
    },
  };
}

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lcars-2592-'));
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('Firestore emulator artifact bootstrap gate (#2592)', () => {
  const ownedTarget = JSON.parse(fs.readFileSync(projectJson, 'utf8')) as {
    targets: Record<
      string,
      { cache?: boolean; options?: { command?: string } }
    >;
  };
  const ownedCommand =
    ownedTarget.targets['test-firestore']?.options?.command ?? '';

  it('keeps the owning target name, its no-cache posture, and the required Verify consumer', () => {
    expect(ownedCommand).toBe('node tools/firestore-emulator-gate.mjs run');
    expect(ownedTarget.targets['test-firestore']?.cache).toBe(false);
    expect(fs.readFileSync(ciWorkflow, 'utf8')).toContain(
      './tools/nx run @agent-lcars/orchestrator:test-firestore',
    );
  });

  it('classifies a cold-cache download failure as artifact bootstrap and never starts the contracts', async () => {
    const f = fixture('unreachable', 99);
    const sentinel = path.join(scratch, 'contracts-ran-unreachable');

    const run = await runGate(['run'], {
      ...f.env,
      FIRESTORE_GATE_EXEC_CMD: writeStub('stub-unreachable.sh'),
      STUB_SENTINEL: sentinel,
      STUB_EVIDENCE: ' Test Files  5 passed',
    });

    expect(run.status).not.toBe(0);
    expect(run.combined).toContain(
      '::error title=Firestore emulator gate failed closed::',
    );
    expect(run.combined).toContain(
      'stage=artifact-bootstrap exit=1 assertionsEvaluated=no',
    );
    expect(run.combined).toContain(
      'bootstrap-attempt=attempt 1: Failed to make request',
    );
    expect(run.combined).toContain('bootstrap-attempt=attempt 3:');
    expect(run.combined).not.toContain('token=abc');
    expect(f.calls()).toBe(3);
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(fs.existsSync(f.jar)).toBe(false);
    expect(run.combined).toContain('no contract assertion was evaluated');
  });

  it('retries firebase setup:emulators:firestore within the bound and reuses Firebase’s cache on the next run', async () => {
    const f = fixture('recovered', 1);
    const env = {
      ...f.env,
      FIRESTORE_GATE_EXEC_CMD: writeStub('stub-recovered.sh'),
      STUB_EVIDENCE: ' Test Files  5 passed',
    };

    const cold = await runGate(['run'], env);
    expect(cold.combined).toContain('status=fetching');
    expect(cold.combined).toContain('status=seeded attempt=2');
    expect(cold.status).toBe(0);
    expect(cold.combined).toContain('status=passed');
    expect(fs.existsSync(f.jar)).toBe(true);
    expect(f.calls()).toBe(2);

    const warm = await runGate(['run'], env);
    expect(warm.status).toBe(0);
    expect(warm.combined).toContain('status=cached');
    expect(f.calls()).toBe(2);
  });

  it('runs contracts with a cached nondefault version when setup would fail', async () => {
    const f = fixture('version-override', 99);
    const version = '9.9.8-test';
    const selectedJar = path.join(
      path.dirname(f.jar),
      `cloud-firestore-emulator-v${version}.jar`,
    );
    fs.mkdirSync(path.dirname(selectedJar), { recursive: true });
    fs.writeFileSync(selectedJar, 'jar');
    const run = await runGate(['run'], {
      ...f.env,
      FIRESTORE_EMULATOR_VERSION: version,
      FIRESTORE_GATE_EXEC_CMD:
        'test -f "$FIREBASE_EMULATORS_PATH/cloud-firestore-emulator-v$FIRESTORE_EMULATOR_VERSION.jar"',
    });

    expect(run.status).toBe(0);
    expect(run.combined).toContain('reason=operator-version-override');
    expect(f.calls()).toBe(0);
  });

  it('uses the installed firebase-tools setup command, which validates size and checksum itself', () => {
    const source = fs.readFileSync(gate, 'utf8');
    expect(source).toContain('pnpm exec firebase setup:emulators:firestore');
    const download = fs.readFileSync(
      path.join(
        repoRoot,
        'node_modules/firebase-tools/lib/emulator/download.js',
      ),
      'utf8',
    );
    expect(download).toContain('validateSize(tmpfile');
    expect(download).toContain('validateChecksum(tmpfile');
  });

  it('fails closed on an evaluated contract failure and does not retry it as infrastructure', async () => {
    const f = fixture('contract');

    const run = await runGate(['run'], {
      ...f.env,
      FIRESTORE_GATE_EXEC_CMD: writeStub('stub-contract.sh'),
      STUB_EXIT: '1',
      STUB_EVIDENCE: ' ❯ store-contract.spec.ts  FAIL',
    });

    expect(run.status).toBe(1);
    expect(run.combined).toContain(
      'stage=contract-execution exit=1 assertionsEvaluated=yes',
    );
    expect(run.combined).toContain('must not be retried into green');
    expect(run.combined).not.toContain('bootstrap-attempt=');
    expect(f.calls()).toBe(1);
  });

  it('reports the deepest stage with evidence, so bootstrap blips and assertions stay separate', async () => {
    const classify = async (name: string, log: string) => {
      const logPath = path.join(scratch, `classify-${name}.log`);
      fs.writeFileSync(logPath, log);
      const run = await runGate(
        ['classify', '--code=1', `--log=${logPath}`],
        {},
      );
      expect(run.status).toBe(0);
      return JSON.parse(run.stdout.trim()) as {
        stage: string;
        assertionsEvaluated: string;
      };
    };

    expect(
      await classify(
        'bootstrap-only',
        'i  firestore: downloading cloud-firestore-emulator-v1.22.0.jar...\n' +
          '[firestore] Error: Failed to make request: socket hang up\n',
      ),
    ).toMatchObject({ stage: 'artifact-bootstrap', assertionsEvaluated: 'no' });

    expect(
      await classify(
        'download-warning-then-assertions',
        'Failed to make request: socket hang up\n' +
          ' RUN  vitest 1.0\n Test Files  4 passed (4)\n ❯ store-contract.spec.ts (2 tests)\n',
      ),
    ).toMatchObject({
      stage: 'contract-execution',
      assertionsEvaluated: 'yes',
    });

    expect(
      await classify(
        'emulator-process',
        'i  firestore: firestore emulator logging to firebase-debug.log\n' +
          '[firestore] java.lang.UnsupportedClassVersionError\n' +
          'i  firestore: Firestore Emulator has exited with code: 1\n',
      ),
    ).toMatchObject({ stage: 'emulator-start', assertionsEvaluated: 'no' });
  });

  it('keeps the preserved diagnostic bounded and sanitized', async () => {
    const f = fixture('sanitized');

    const run = await runGate(['run'], {
      ...f.env,
      FIRESTORE_GATE_EXEC_CMD: writeStub('stub-sanitized.sh'),
      STUB_EXIT: '1',
      STUB_NOISE: '1',
      STUB_SECRET: 'supersecrettranscriptvalue',
    });

    expect(run.status).toBe(1);
    expect(run.combined).not.toContain('supersecrettranscriptvalue');
    expect(run.combined).toContain('[redacted]');
    expect(run.combined).toContain('bounded sanitized log tail');
    const tail = run.combined
      .split('\n')
      .filter((line) => line.startsWith('[firestore-gate]'));
    expect(tail.length).toBeLessThan(60);
    expect(Buffer.byteLength(run.stderr, 'utf8')).toBeLessThan(8_000);
  });

  it('leaves an operator-supplied emulator binary to the operator instead of seeding a second artifact', async () => {
    const f = fixture('override');
    const binary = path.join(scratch, 'operator-owned.jar');
    fs.writeFileSync(binary, 'jar');

    const run = await runGate(['run'], {
      ...f.env,
      FIRESTORE_EMULATOR_BINARY_PATH: binary,
      FIRESTORE_GATE_EXEC_CMD: writeStub('stub-override.sh'),
    });

    expect(run.status).toBe(0);
    expect(run.combined).toContain(
      'status=skipped reason=operator-binary-override',
    );
    expect(f.calls()).toBe(0);
  });
});
