// Fetch on the builder CPU while preserving the target's optional packages.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [architecture, store = '/pnpm-store', cache = '/pnpm-cache'] =
  process.argv.slice(2);
const targetCPU = { amd64: 'x64', arm64: 'arm64' }[architecture];

try {
  if (!targetCPU)
    throw new Error(`unsupported seed target architecture: ${architecture}`);
  const config = spawnSync(
    'pnpm',
    ['config', 'get', 'supportedArchitectures', '--json'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 64 * 1024,
    },
  );
  if (config.error || config.status !== 0)
    throw new Error('could not read pnpm supportedArchitectures.cpu');
  const raw = config.stdout.trim();
  const architectures =
    raw === '' || raw === 'undefined' ? null : JSON.parse(raw);
  const cpus = architectures?.cpu ?? ['current'];
  if (
    !Array.isArray(cpus) ||
    cpus.some((cpu) => typeof cpu !== 'string' || !cpu)
  ) {
    throw new Error(
      'pnpm supportedArchitectures.cpu must be an array of nonempty strings',
    );
  }
  const cpu = [
    ...new Set(cpus.map((cpu) => (cpu === 'current' ? targetCPU : cpu))),
  ];
  // pnpm 12 fetch dropped --cpu. Override the full object to retain OS and
  // libc filters. pnpm 11 treats that JSON as a string and needs --cpu.
  const { packageManager } = JSON.parse(readFileSync('package.json', 'utf8'));
  const flags = packageManager.startsWith('pnpm@12.')
    ? [
        `--config.supported-architectures=${JSON.stringify({ ...architectures, cpu })}`,
      ]
    : cpu.map((value) => `--cpu=${value}`);
  const result = spawnSync(
    'pnpm',
    [
      'fetch',
      '--frozen-lockfile',
      '--ignore-scripts',
      ...flags,
      // pnpm 11.29.0 skips writing the metadata mirror when
      // minimum-release-age is exactly 0; a 1-minute cutoff still accepts
      // every committed lockfile version and keeps the cache usable offline.
      '--config.minimum-release-age=1',
      '--store-dir',
      store,
      '--config.cache-dir=' + cache,
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(`pnpm seed fetch: ${error.message}`);
  process.exitCode = 1;
}
