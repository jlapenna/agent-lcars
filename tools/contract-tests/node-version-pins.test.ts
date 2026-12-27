import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

// Node images pin a major tag (`node:<major>-slim@sha256:...`), so Renovate
// moves patch releases via digest bumps alone without needing exact x.y.z
// copies across the repo. The runner image's NODE_BUILD_BASE is tag-only: the
// canonical publisher freezes its digest. This test enforces major-version alignment so a
// deliberate major upgrade cannot leave an image, workflow, or distroless
// base behind.
const read = (file: string) => readFileSync(file, 'utf8');

function majors(file: string, pattern: RegExp): string[] {
  return [...read(file).matchAll(pattern)].map((match) => match[1]);
}

const major = String.raw`(\d+)`;
const base = majors(
  'apps/runner-autoscaler/control-plane-image/Dockerfile',
  new RegExp(String.raw`^FROM node:${major}-slim@sha256:`, 'gm'),
);

const copies: [string, RegExp][] = [
  [
    'apps/artifact-viewer/Dockerfile',
    new RegExp(
      String.raw`^FROM --platform=\$BUILDPLATFORM node:${major}-slim@sha256:`,
      'gm',
    ),
  ],
  [
    'tools/e2e/Dockerfile',
    new RegExp(String.raw`^FROM node:${major}-slim@sha256:`, 'gm'),
  ],
  [
    'apps/runner-autoscaler/claw-image/Dockerfile',
    new RegExp(String.raw`^FROM node:${major}-bookworm@sha256:`, 'gm'),
  ],
  [
    'apps/runner-autoscaler/runner-image/Dockerfile',
    new RegExp(String.raw`^ARG NODE_BUILD_BASE=node:${major}-slim$`, 'gm'),
  ],
  [
    'apps/runner-autoscaler/runner-image/Dockerfile',
    new RegExp(String.raw`^ARG NODE_MAJOR=${major}$`, 'gm'),
  ],
  [
    'apps/runner-autoscaler/control-plane-image/verify-runtime.sh',
    new RegExp(
      String.raw`process\.versions\.node\.split\("\."\)\[0\]'\)" = ${major}`,
      'g',
    ),
  ],
  [
    'tools/e2e/Dockerfile',
    new RegExp(
      String.raw`process\.versions\.node\.split\("\."\)\[0\]'\)" = ${major}`,
      'g',
    ),
  ],
  [
    'tools/e2e-runner/Dockerfile',
    new RegExp(
      String.raw`process\.versions\.node\.split\("\."\)\[0\]'\)" = ${major}`,
      'g',
    ),
  ],
  [
    '.github/actions/setup-node-pnpm/action.yml',
    new RegExp(
      String.raw`node-version:\n(?:\s+[a-z]+:.*\n)*?\s+default: '${major}'`,
      'g',
    ),
  ],
];

describe('Node runtime pins', () => {
  it('has exactly one base image major', () => {
    expect(base).toHaveLength(1);
  });

  it.each(copies)('%s matches the node base image major', (file, pattern) => {
    const found = majors(file, pattern);
    expect(found.length).toBeGreaterThan(0);
    expect(new Set(found)).toEqual(new Set(base));
  });

  it('runs the console on a distroless image of the pinned major', () => {
    // Distroless names its image by Node major and floats the patch, so
    // Renovate moves only its digest. #3104 moved every other pin to Node 26
    // while production kept running 24.22.1 on nodejs24-debian13.
    const builder = read('tools/build-console-container.mjs');
    const distrolessMajors = [
      ...builder.matchAll(
        /gcr\.io\/distroless\/nodejs(\d+)-debian\d+:nonroot@sha256:/g,
      ),
    ].map((match) => match[1]);
    expect(distrolessMajors).toHaveLength(1);
    expect(distrolessMajors).toEqual(base);
    const config = JSON.parse(read('renovate.json')) as {
      customManagers: {
        managerFilePatterns: string[];
        matchStrings: string[];
      }[];
    };
    const digests = config.customManagers
      .filter((manager) =>
        manager.managerFilePatterns.some((pattern) =>
          new RegExp(pattern.slice(1, -1)).test(
            'tools/build-console-container.mjs',
          ),
        ),
      )
      .flatMap((manager) =>
        manager.matchStrings.flatMap((matchString) =>
          [...builder.matchAll(new RegExp(matchString, 'g'))].map(
            (match) => match.groups?.['currentDigest'],
          ),
        ),
      );
    expect(digests).toHaveLength(1);
    expect(digests[0]).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('installs NodeSource from the channel of the pinned major', () => {
    // A hard-coded node_<major>.x channel lets a major bump pass every pin
    // check and then fail apt-get install at publication.
    const dockerfile = read('apps/runner-autoscaler/runner-image/Dockerfile');
    expect(dockerfile).toContain(
      'https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main',
    );
    expect(dockerfile).not.toMatch(/deb\.nodesource\.com\/node_\d+\.x/);
  });
});
