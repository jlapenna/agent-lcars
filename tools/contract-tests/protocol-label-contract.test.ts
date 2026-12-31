import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
// The label rules live in the main protocol and its implementation reference.
const protocol = ['agent-protocol.md', 'implement.md']
  .map((file) =>
    readFileSync(
      path.join(
        repoRoot,
        'agents/shared/skills/agent-protocol/reference',
        file,
      ),
      'utf8',
    ),
  )
  .join('\n');

interface LabelManifest {
  labels: Record<string, unknown>;
  repositories: Record<string, { labels: string[] }>;
}

const manifest = JSON.parse(
  readFileSync(path.join(repoRoot, 'config/github-labels.json'), 'utf8'),
) as LabelManifest;

const protocolCiLabels = [
  ...new Set(
    [...protocol.matchAll(/`(ci:[a-z0-9:-]+)`/g)].map((match) => match[1]),
  ),
].sort();

function repositoriesDeclaring(label: string): string[] {
  return Object.entries(manifest.repositories)
    .filter(([, profile]) => profile.labels.includes(label))
    .map(([repository]) => repository)
    .sort();
}

describe('published protocol CI label contract', () => {
  it('finds exact ci:* controls in the protocol', () => {
    expect(protocolCiLabels).toContain('ci:run-functional-e2e');
    expect(protocolCiLabels).toContain('ci:run-e2e');
  });

  it.each(protocolCiLabels)(
    '%s is declared and assigned by the canonical manifest',
    (label) => {
      expect(manifest.labels[label]).toBeDefined();
      expect(repositoriesDeclaring(label).length).toBeGreaterThan(0);
    },
  );

  it('declares the unified review label on every repository that supports PR review labels', () => {
    expect(manifest.labels.review).toBeDefined();
    expect(repositoriesDeclaring('review')).toEqual(
      repositoriesDeclaring('review:claude'),
    );
  });

  it('forbids parking or hold labels on queued self-hosted CI runs and /actions/runners 403s', () => {
    const indexRef = readFileSync(
      path.join(
        repoRoot,
        'agents/shared/skills/agent-protocol/reference/index.md',
      ),
      'utf8',
    );
    expect(indexRef).toMatch(/\/actions\/runners/);
    expect(indexRef).toMatch(
      /never park.*status:needs-human.*status:blocked|status:needs-human.*status:blocked.*disarm/is,
    );
  });
});
