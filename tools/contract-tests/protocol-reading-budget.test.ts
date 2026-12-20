import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

// Every dispatch reads the shared protocol before any work, and every
// implementation, reply or event dispatch also reads implement.md. A file
// over a provider's single-read limit comes back truncated and is re-read in
// slices: Codex caps one command's output near 10k tokens and Antigravity
// truncates a read at 46,080 bytes. These budgets keep each file whole in one
// read and keep the main file from growing back into the implementation
// reference it was split from (agent-protocol SKILL.md).
const referenceDir = path.resolve(
  import.meta.dirname,
  '../../agents/shared/skills/agent-protocol/reference',
);

const files = {
  core: 'agent-protocol.md',
  implement: 'implement.md',
  index: 'index.md',
} as const;

type FileKey = keyof typeof files;

function read(key: FileKey): string {
  return readFileSync(path.join(referenceDir, files[key]), 'utf8');
}

function bytes(key: FileKey): number {
  return Buffer.byteLength(read(key), 'utf8');
}

function sectionNumbers(key: FileKey): number[] {
  return [...read(key).matchAll(/^## (\d+)\. /gm)].map((match) =>
    Number(match[1]),
  );
}

// GitHub's heading anchor: lowercase, drop punctuation, spaces to hyphens.
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function anchors(key: FileKey): Set<string> {
  return new Set(
    [...read(key).matchAll(/^#{1,6} (.+)$/gm)].map((match) => slug(match[1])),
  );
}

const allSections = Array.from({ length: 15 }, (_, index) => index);

describe('agent protocol reading budget', () => {
  it('keeps the main protocol small enough to read before every dispatch', () => {
    expect(bytes('core')).toBeLessThanOrEqual(24_000);
  });

  it('keeps the implementation reference within its budget', () => {
    expect(bytes('implement')).toBeLessThanOrEqual(36_000);
  });

  it.each(Object.keys(files) as FileKey[])(
    'keeps %s under every provider single-read limit',
    (key) => {
      expect(bytes(key)).toBeLessThan(40_000);
    },
  );

  it('keeps every section heading in the main file exactly once', () => {
    expect(sectionNumbers('core')).toEqual(allSections);
  });

  it('continues only the implementation-only sections in implement.md', () => {
    expect(sectionNumbers('implement')).toEqual([4, 5, 6, 7]);
  });

  it('keeps only the situational sections in index.md', () => {
    expect(sectionNumbers('index')).toEqual([0, 8, 10, 13, 14]);
  });

  it('resolves every cross-file link between the protocol files', () => {
    const missing: string[] = [];
    for (const from of Object.keys(files) as FileKey[]) {
      for (const match of read(from).matchAll(
        /\]\((agent-protocol|implement|index)\.md#([^)]+)\)/g,
      )) {
        const target = (Object.keys(files) as FileKey[]).find(
          (key) => files[key] === `${match[1]}.md`,
        );
        if (!target || !anchors(target).has(match[2])) {
          missing.push(`${files[from]} -> ${match[1]}.md#${match[2]}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
