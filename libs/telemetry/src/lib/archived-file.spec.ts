import { describe, expect, it } from 'vitest';

import { isArchivedFileOf } from './archived-file';

const RUN = 'runs/42/claude-code';
const HOST = 'hosts/laforge/claude-code/s1';

describe('isArchivedFileOf', () => {
  it.each([
    `${RUN}/s1.jsonl`,
    'runs/7/opencode/s1.export.json',
    `${RUN}/s1/tool-results/a.txt`,
    `${RUN}/subagents/s1--subagent--a1.jsonl`,
    `${RUN}/s1--subagent--a1/tool-results/a.txt`,
    `${HOST}/s1.jsonl`,
    `${HOST}/subagents/agent-a1.jsonl`,
    'hosts/pike/codex/s1/s1.jsonl',
  ])('finds %s for the session', (name) => {
    expect(isArchivedFileOf('s1', name)).toBe(true);
  });

  it.each([
    `${RUN}/s10.jsonl`,
    `${RUN}/s1-b.jsonl`,
    `${RUN}/s1--subagent--.jsonl`,
    `${RUN}/subagents/s10--subagent--a1.jsonl`,
    `${RUN}/s10/s1.jsonl`,
    'runs/s1/claude-code/other.jsonl',
    'hosts/laforge/claude-code/s10/s1.jsonl',
    'hosts/s1/claude-code/other/other.jsonl',
    'hosts/laforge/claude-code/s1',
    'other/laforge/claude-code/s1/s1.jsonl',
    'hosts/laforge/unknown/s1/s1.jsonl',
  ])('leaves %s alone', (name) => {
    expect(isArchivedFileOf('s1', name)).toBe(false);
  });

  it('finds only its own files for a subagent', () => {
    const id = 's1--subagent--a1';
    const mine = [
      `${RUN}/subagents/${id}.jsonl`,
      `${HOST}/subagents/agent-a1.jsonl`,
      `${HOST}/subagents/agent-a1.meta.json`,
      `${HOST}/subagents/model-calls/log.jsonl`,
    ];
    const others = [
      `${RUN}/s1.jsonl`,
      `${HOST}/s1.jsonl`,
      `${HOST}/subagents/agent-a10.jsonl`,
      `${HOST}/subagents/agent-a1.b.jsonl`,
      `${HOST}/tool-results/agent-a1.jsonl`,
      'hosts/laforge/claude-code/s2/subagents/agent-a1.jsonl',
      'hosts/laforge/claude-code/s2/subagents/model-calls/log.jsonl',
    ];
    expect(
      [...mine, ...others].filter((name) => isArchivedFileOf(id, name)),
    ).toEqual(mine);
  });
});
