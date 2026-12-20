import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeEach, expect, it, vi } from 'vitest';

import { executeJobSecretsCommand } from './job-secrets-command';
import { readProtectedStdin } from './protected-stdin';
import type { WorkCommandDeps } from './work-command';

// The real-pipe test below runs the reader in its own child process; this
// in-process mock only proves the command uses that reader by default.
vi.mock('./protected-stdin', () => ({
  readProtectedStdin: vi.fn(async () => 'fixture-delayed-value'),
}));

let deps: WorkCommandDeps;
beforeEach(() => {
  deps = {
    origin: 'https://console.test',
    token: async () => 'fixture-admin-token',
    fetchImpl: vi.fn(async () =>
      Response.json({ version: '2' }),
    ) as unknown as typeof fetch,
    stdout: vi.fn(),
    stderr: vi.fn(),
    now: () => new Date(),
    sleep: async () => undefined,
  };
});
it('uploads only protected stdin and prints only a validated version identifier', async () => {
  expect(
    await executeJobSecretsCommand(
      ['upload', 'example'],
      deps,
      () => 'fixture-private-value',
    ),
  ).toEqual({ ok: true });
  expect(deps.fetchImpl).toHaveBeenCalledWith(
    'https://console.test/api/work/v1/credentials/secrets/example/versions',
    expect.objectContaining({
      body: JSON.stringify({ value: 'fixture-private-value' }),
      redirect: 'error',
    }),
  );
  expect(deps.stdout).toHaveBeenCalledExactlyOnceWith('{"version":"2"}');
  expect(deps.stderr).not.toHaveBeenCalled();
});
it('reads protected stdin by default when no reader is injected', async () => {
  expect(await executeJobSecretsCommand(['upload', 'example'], deps)).toEqual({
    ok: true,
  });
  expect(readProtectedStdin).toHaveBeenCalledOnce();
  expect(deps.fetchImpl).toHaveBeenCalledWith(
    'https://console.test/api/work/v1/credentials/secrets/example/versions',
    expect.objectContaining({
      body: JSON.stringify({ value: 'fixture-delayed-value' }),
    }),
  );
});
it.each(['sdk-error', 'error-body', 'invalid-success'])(
  'does not reflect secrets from %s',
  async (failure) => {
    vi.mocked(deps.fetchImpl).mockImplementation(async () => {
      if (failure === 'sdk-error') throw new Error('fixture-private-value');
      return Response.json(
        { value: 'fixture-private-value', version: 'fixture-private-value' },
        { status: failure === 'error-body' ? 409 : 200 },
      );
    });
    expect(
      (
        await executeJobSecretsCommand(
          ['upload', 'example'],
          deps,
          () => 'fixture-private-value',
        )
      ).ok,
    ).toBe(false);
    expect(deps.stdout).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(deps.stderr).mock.calls)).not.toContain(
      'fixture-private-value',
    );
  },
);
it('does not accept a secret value as an extra argument', async () => {
  expect(
    (
      await executeJobSecretsCommand(
        ['upload', 'example', 'fixture-private-value'],
        deps,
      )
    ).ok,
  ).toBe(false);
  expect(deps.fetchImpl).not.toHaveBeenCalled();
});

it('waits for delayed protected pipe input instead of treating EAGAIN as failure', async () => {
  // The child loads only the dependency-free reader: importing the whole
  // command (and @agent-lcars/work) cold under tsx took over 10 s on a loaded
  // 2-CPU runner, so the spawn timeout killed it before input was written.
  // It signals only once the reader is already waiting on the empty pipe.
  const moduleUrl = pathToFileURL(
    resolve(__dirname, 'protected-stdin.ts'),
  ).href;
  const root = resolve(__dirname, '../../../..');
  const script = `import { readProtectedStdin } from ${JSON.stringify(moduleUrl)};
    const pending = readProtectedStdin();
    process.send('reading');
    process.stdout.write(JSON.stringify({ value: await pending }));
    process.disconnect();`;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      timeout: 10000,
    },
  );
  const output: Buffer[] = [];
  child.stdout!.on('data', (chunk: Buffer) => output.push(chunk));
  child.stderr!.resume();
  child.stdin!.on('error', () => undefined);
  child.once('message', () =>
    setTimeout(() => child.stdin!.end('fixture-delayed-value'), 75),
  );
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  expect(code).toBe(0);
  expect(JSON.parse(Buffer.concat(output).toString('utf8'))).toEqual({
    value: 'fixture-delayed-value',
  });
}, 15000);
