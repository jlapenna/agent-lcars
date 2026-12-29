import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  discoverToolResults,
  sessionIdFromTranscriptPath,
} from './transcript-file';

const ID = '99929eb3-a69d-45aa-a3fa-2c2d34b0f151';

describe('sessionIdFromTranscriptPath', () => {
  it.each([
    ['claude-code', `/p/proj/${ID}.jsonl`, ID],
    [
      'claude-code',
      `/p/proj/${ID}/subagents/agent-a1b2.jsonl`,
      `${ID}--subagent--a1b2`,
    ],
    ['codex', `/s/2026/12/29/rollout-2026-12-29T01-02-03-${ID}.jsonl`, ID],
    ['pi', `/s/--p--/2026-12-25T17-44-10-718Z_${ID}.jsonl`, ID],
    ['antigravity', `/b/${ID}/.system_generated/logs/transcript.jsonl`, ID],
    ['opencode', '/x/sessions/ses_abc.jsonl', 'ses_abc'],
  ] as const)('reads the %s session from %s', (agent, file, expected) => {
    expect(sessionIdFromTranscriptPath(agent, file)).toBe(expected);
  });

  it.each([
    ['antigravity', `/b/${ID}/.system_generated/logs/transcript_full.jsonl`],
    ['antigravity', `/b/${ID}/.system_generated/logs/chunks/0.jsonl`],
    ['codex', '/s/history.jsonl'],
    ['openclaw', '/x/a.jsonl'],
  ] as const)('refuses %s file %s', (agent, file) => {
    expect(sessionIdFromTranscriptPath(agent, file)).toBeUndefined();
  });
});

describe('discoverToolResults', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true });
    dir = undefined;
  });

  it("lists the files beside a session's own transcript only", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-results-'));
    const results = path.join(dir, ID, 'tool-results');
    fs.mkdirSync(results, { recursive: true });
    fs.writeFileSync(path.join(results, 'a.txt'), 'x');
    expect(discoverToolResults(path.join(dir, `${ID}.jsonl`))).toEqual([
      { file: path.join(results, 'a.txt'), name: 'tool-results/a.txt' },
    ]);
    expect(
      discoverToolResults(path.join(dir, ID, 'subagents', 'agent-a1.jsonl')),
    ).toEqual([]);
    expect(discoverToolResults(path.join(dir, 'other.jsonl'))).toEqual([]);
  });
});
