import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const image = 'apps/runner-autoscaler/runner-image/';
const read = (path: string) => readFileSync(resolve(path), 'utf8');
const json = (path: string) => JSON.parse(read(path));
const config = json('renovate.json');
const releases = json(image + 'runtime-releases.json').releases as Array<{
  repository: string;
  version: string;
  architecture: string;
  asset: string;
  sha256: string;
}>;

function extracted(path: string) {
  return config.customManagers.flatMap(
    (manager: {
      managerFilePatterns: string[];
      matchStrings: string[];
      depNameTemplate?: string;
    }) => {
      if (
        !manager.managerFilePatterns.some((pattern) =>
          new RegExp(pattern.slice(1, -1)).test(path),
        )
      )
        return [];
      return manager.matchStrings.flatMap((pattern) =>
        [...read(path).matchAll(new RegExp(pattern, 'g'))].map((match) => ({
          depName: manager.depNameTemplate,
          ...match.groups,
        })),
      );
    },
  );
}

describe('native runtime dependency declarations', () => {
  it.each([
    'google-antigravity/antigravity-cli',
    'aaif-goose/goose',
    'twpayne/chezmoi',
  ])(
    'locks %s on both platforms in runtime-releases.json alone, where the updater moves it',
    (repository) => {
      const platforms = releases.filter(
        (release) => release.repository === repository,
      );
      expect(platforms.map((release) => release.architecture).sort()).toEqual([
        'amd64',
        'arm64',
      ]);
      expect(new Set(platforms.map((release) => release.version)).size).toBe(1);
      const locks = extracted(image + 'runtime-releases.json');
      for (const release of platforms) {
        expect(release.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(locks).toContainEqual({
          depName: repository,
          currentValue: release.version,
          currentDigest: release.sha256,
        });
      }
      // No second file records the version: every custom manager that
      // reports this tool reads the lock.
      for (const manager of config.customManagers) {
        if (manager.depNameTemplate === repository) {
          throw new Error(`${repository} has a second version selector`);
        }
      }
    },
  );

  it.each([
    ['gitleaks/gitleaks', 'repo-checks.env', /GITLEAKS_VERSION=([0-9.]+)/],
    ['koalaman/shellcheck', 'repo-checks.env', /SHELLCHECK_VERSION=([0-9.]+)/],
  ])(
    'tracks %s from its version selector and both platform locks with the updater',
    (repository, selector, pattern) => {
      const version = pattern.exec(read(image + selector))![1];
      expect(extracted(image + selector)).toContainEqual({
        depName: repository,
        currentValue: version,
      });
      const platforms = releases.filter(
        (release) => release.repository === repository,
      );
      expect(platforms.map((release) => release.architecture).sort()).toEqual([
        'amd64',
        'arm64',
      ]);
      const locks = extracted(image + 'runtime-releases.json');
      for (const release of platforms) {
        expect(release.version.replace(/^v/, '')).toBe(
          version.replace(/^v/, ''),
        );
        expect(locks).toContainEqual({
          depName: release.repository,
          currentValue: release.version,
          currentDigest: release.sha256,
        });
      }
    },
  );

  it('keeps the npm CLI manifest and lock usable on both fleet architectures', () => {
    const manifest = json(image + 'runtime-clis/package.json');
    const lock = json(image + 'runtime-clis/package-lock.json');
    expect(lock.packages[''].dependencies).toEqual(manifest.dependencies);
    for (const name of ['@openai/codex', '@anthropic-ai/claude-code']) {
      expect(lock.packages['node_modules/' + name].version).toBe(
        manifest.dependencies[name],
      );
      for (const architecture of ['x64', 'arm64']) {
        const binary =
          lock.packages['node_modules/' + name + '-linux-' + architecture];
        expect(binary.cpu).toContain(architecture);
        expect(binary.os).toContain('linux');
        expect(binary.integrity).toMatch(/^sha512-/);
      }
    }
  });

  it('pins OpenCode in exactly one place: the runner CLI manifest, with both fleet binaries locked', () => {
    const manifest = json(image + 'runtime-clis/package.json');
    const lock = json(image + 'runtime-clis/package-lock.json');
    const version = manifest.dependencies['@opencode/cli'];
    expect(version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    // The Dockerfile links these two: the x64 baseline build runs on hosts
    // without AVX2, and arm64 is the other fleet architecture.
    for (const name of ['cli-linux-x64-baseline', 'cli-linux-arm64']) {
      const binary = lock.packages['node_modules/@opencode/' + name];
      expect(binary.version).toBe(version);
      expect(binary.os).toEqual(['linux']);
      expect(binary.integrity).toMatch(/^sha512-/);
    }
    expect(
      releases.some((release) => release.repository === 'anomalyco/opencode'),
    ).toBe(false);
    expect(existsSync('agents/opencode/package.json')).toBe(false);
  });

  it('lands OpenCode updates unattended in their own pull request', () => {
    type Rule = {
      groupSlug?: string;
      matchDepNames?: string[];
      automerge?: boolean;
      draftPR?: boolean;
    };
    const rules = (config.packageRules as Rule[]).filter((rule) =>
      rule.matchDepNames?.some((name) => name.includes('opencode')),
    );
    // No rule may hold OpenCode back as a draft or turn its automerge off,
    // which is what parked #3801 on the maintainer.
    expect(rules).toEqual([
      expect.objectContaining({
        matchDepNames: ['@opencode/cli'],
        groupSlug: 'opencode-runtime',
      }),
    ]);
    expect(rules[0].automerge).toBeUndefined();
    expect(rules[0].draftPR).toBeUndefined();
  });
});
