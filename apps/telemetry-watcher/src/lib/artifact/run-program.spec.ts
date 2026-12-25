import { describe, expect, it } from 'vitest';

import { runProgram } from './run-program';

const node = (script: string, timeout = 10_000) =>
  runProgram(process.execPath, ['-e', script], timeout);

describe('runProgram', () => {
  it('reports the exit code and output', async () => {
    expect(
      await node("console.log('out'); console.error('err'); process.exit(3)"),
    ).toEqual({ status: 3, stdout: 'out\n', stderr: 'err\n' });
  });

  it('leaves the event loop free while the program runs', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    await node('setTimeout(() => {}, 100)');
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(1);
  });

  it('says why a program did not finish', async () => {
    const missing = await runProgram('/nonexistent/program', [], 1000);
    expect(missing).toMatchObject({ status: null });
    expect(missing.stderr).toContain('ENOENT');
    expect(await node('setInterval(() => {}, 1000)', 100)).toMatchObject({
      status: null,
    });
  });
});
