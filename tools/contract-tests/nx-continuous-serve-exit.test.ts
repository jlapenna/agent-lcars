import { spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Regression for #2325: a standalone foreground `nx run` of a `continuous`
// serve target reported `Successfully ran target` and exited 0 after the
// command had already died on a fatal startup error. The orchestrator fix
// shipped upstream in Nx 24.0.5 (`nrwl/nx#37756`); this keeps only the
// repository-owned contract: the supported development entrypoint (what
// `pnpm dev` runs) exits nonzero when its stack cannot start.

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const nx = path.join(repoRoot, 'node_modules/.bin/nx');
const portCount = 7; // tools/dev-console.mjs buildPorts(base..base+6)

type NxRun = { status: number; output: string };

function runNx(cwd: string, args: string[], timeout: number): NxRun {
  const result = spawnSync(nx, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    // Minimal and hermetic: no daemon to talk to, no shared cache to write,
    // and no ambient credentials crossing into the task process.
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: process.env['HOME'] ?? os.homedir(),
      NX_DAEMON: 'false',
      NX_SKIP_NX_CACHE: 'true',
    },
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

async function closeAll(servers: Array<net.Server>): Promise<void> {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
}

// Reserves a genuinely free contiguous range so the occupied-port run cannot
// collide with anything else on a shared runner.
async function reservePortRange(
  count: number,
): Promise<{ base: number; servers: Array<net.Server> }> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const base = 20_000 + Math.floor(Math.random() * 40_000);
    const servers: Array<net.Server> = [];
    try {
      for (let offset = 0; offset < count; offset += 1) {
        const server = net.createServer((socket) => socket.end('still alive'));
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(base + offset, '127.0.0.1', () => resolve());
        });
        servers.push(server);
      }
      return { base, servers };
    } catch {
      await closeAll(servers);
    }
  }
  throw new Error('could not reserve a free contiguous port range');
}

describe('Nx continuous task exit contract (#2325)', () => {
  it(
    'exits nonzero from the supported development entrypoint on a fatal startup error',
    { timeout: 180_000 },
    async () => {
      const { base, servers } = await reservePortRange(portCount);
      try {
        const run = runNx(
          repoRoot,
          [
            'run',
            '@agent-lcars/console:serve-emulator',
            '--port-base',
            String(base),
          ],
          150_000,
        );
        expect(run.output).toContain(
          `port ${base} is unavailable (EADDRINUSE)`,
        );
        expect(run.output).toContain('is continuous but exited with code 1');
        expect(run.output).not.toContain('Successfully ran target');
        expect(run.status).toBe(1);
        // The refused stack stays whoever else owns it (#2269): a failed
        // diagnostic must not have taken it down.
        expect(servers.every((server) => server.listening)).toBe(true);
      } finally {
        await closeAll(servers);
      }
    },
  );
});
