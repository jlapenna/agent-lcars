import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  parseTranscriptTimeline,
  RENDERABLE_TRANSCRIPT_AGENTS,
  type TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createTreeBuilder, sessionTrajectory } from './session-trajectory';
import { exportAtif } from './timeline-tools';
import { TrajectorySections } from './trajectory-sections';

const clips = {
  'claude-code': ['timeline-claude.jsonl', 'Read'],
  codex: ['timeline-codex.jsonl', 'read'],
  antigravity: ['timeline-antigravity.jsonl', 'view_file'],
  opencode: ['timeline-opencode.json', 'read'],
  openclaw: ['timeline-openclaw.jsonl', 'read'],
  goose: ['timeline-goose.jsonl', 'read'],
} as const;

function fixture(name: string) {
  return readFileSync(
    join(__dirname, '../../../../../../libs/telemetry/src/lib/fixtures', name),
    'utf8',
  );
}

beforeEach(() =>
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  ),
);
afterEach(() => vi.unstubAllGlobals());

function show(events: TranscriptTimelineEvent[]) {
  const doc = sessionTrajectory(events)!;
  const tree = createTreeBuilder()(doc)!;
  render(
    <MantineProvider>
      <TrajectorySections tree={tree} />
    </MantineProvider>,
  );
  return {
    steps: doc.trajectories[0].steps,
    calls: tree.children.flatMap((node) =>
      node.type === 'step'
        ? node.children.filter((c) => c.type === 'call')
        : [],
    ),
  };
}

it('covers the renderable harness set', () => {
  expect([...Object.keys(clips), 'pi'].sort()).toEqual(
    [...RENDERABLE_TRANSCRIPT_AGENTS].sort(),
  );
});

// Exercise the installed release all the way through its renderer. In
// particular, a native parser passing does not prove that its output renders.
it.each(Object.keys(clips) as (keyof typeof clips)[])(
  'renders and exports the %s recording',
  (agent) => {
    const [name, tool] = clips[agent];
    const { events, hadUnparseableLines } = parseTranscriptTimeline(
      fixture(name),
      agent,
    );
    expect(hadUnparseableLines).toBe(false);
    const { steps, calls } = show(events);
    const atif = exportAtif(events, agent, 'sample', false);
    expect(atif).toContain('"unpaired":false');
    expect(steps.map((step) => step.source)).toEqual([
      'user',
      'agent',
      'agent',
    ]);
    expect(screen.getByLabelText('Prompt')).toHaveTextContent('Inspect file');
    expect(screen.getByText('Agent reply').parentElement).toHaveTextContent(
      'Done',
    );
    expect(steps[1].actions).toMatchObject([
      { name: tool, output: [{ text: 'contents' }] },
    ]);
    expect(JSON.stringify(steps[1].actions?.[0].arguments)).toContain('demo');
    expect(calls).toMatchObject([{ tool, status: 'done' }]);
    expect(atif).toContain('"text":"contents"');
  },
);

it('keeps the order and timing of the resumed Pi conversation', () => {
  const { events } = parseTranscriptTimeline(fixture('pi-session.jsonl'), 'pi');
  const { steps } = show(events);
  const atif = exportAtif(events, 'pi', 'sample', false);

  expect(steps.map((step) => step.source)).toEqual([
    'user',
    'agent',
    'user',
    'agent',
  ]);
  expect(steps[0].start_time).toBe('2026-12-23T07:00:08.692Z');
  expect(
    screen
      .getAllByRole('listitem', { name: /^(Prompt|Agent)$/ })
      .map((row) => row.textContent),
  ).toEqual(['local prompt', 'local reply', 'resume prompt', 'local reply']);
  expect(atif).toContain('resume prompt');

  expect(steps.at(-1)?.start_time).toBe('2026-12-23T07:00:09.440Z');
});

it('preserves OpenCode execution time and terminal status', () => {
  const { events } = parseTranscriptTimeline(
    fixture(clips.opencode[0]),
    'opencode',
  );
  const { calls } = show(events);
  const atif = exportAtif(events, 'opencode', 'sample', false);

  expect(calls[0]).toMatchObject({ start: 2000, end: 3000 });
  expect(atif).toContain('"start_time":"1970-01-01T00:00:02.000Z"');
  expect(atif).toContain('Result: succeeded');
});

it('keeps ID-less OpenCode success and failure distinct', () => {
  const { events } = parseTranscriptTimeline(
    fixture('opencode-export.json'),
    'opencode',
  );
  const { calls } = show(events);
  expect(calls).toMatchObject([
    { tool: 'bash', status: 'done', start: 1787052695291, end: 1787052702281 },
    { tool: 'read', status: 'failed' },
  ]);
  expect(screen.getByText(/File not found/)).toBeVisible();
  expect(screen.queryByText(/completed tools/)).toBeNull();
});

it('folds adjacent successes while leaving failures and pending calls visible', async () => {
  const call = (name: string, file: string) => ({
    kind: 'tool_use' as const,
    name,
    inputJson: JSON.stringify({ file_path: file }),
  });
  const result = { kind: 'tool_result' as const, content: 'contents' };
  show([
    call('Read', 'first.txt'),
    result,
    call('Glob', 'second.txt'),
    result,
    call('Read', 'missing.txt'),
    { ...result, isError: true, content: 'Missing input' },
    call('Read', 'pending.txt'),
  ]);
  const summary = screen.getByText('2 completed tools · Read, Glob');
  expect(screen.getByText(/Missing input/)).toBeVisible();
  expect(screen.getByText(/pending.txt/)).toBeVisible();
  expect(screen.queryByText(/first.txt/)).toBeNull();
  fireEvent.click(summary);
  expect(await screen.findByText(/first.txt/)).toBeVisible();
});

it('exposes commands, recorded file changes and a visible failure outside tool groups', () => {
  show([
    { kind: 'tool_use', name: 'Bash', inputJson: '{"command":"npm test"}' },
    { kind: 'tool_result', isError: true, content: 'assertion failed' },
    {
      kind: 'tool_use',
      name: 'Edit',
      inputJson:
        '{"file_path":"README.md","old_string":"before","new_string":"after"}',
    },
    { kind: 'tool_result', content: 'saved' },
  ]);
  expect(
    screen.getByRole('button', { name: /npm test.*response/i }),
  ).toBeVisible();
  expect(screen.getByText('Bash failed')).toBeVisible();
  const diff = document.querySelector(
    '[data-slot="trajectory-transcript-diff"]',
  );
  // The renderer inserts word joiners between code characters.
  expect(diff).toBeVisible();
  expect(diff?.textContent?.replaceAll('\u2060', '')).toContain('beforeafter');
});
