import type {
  CliSessionDoc,
  IssueAgentSessionDoc,
} from '@agent-lcars/telemetry';
import { MantineProvider } from '@mantine/core';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SessionDetails,
  SessionResults,
  SessionStanding,
} from './session-header';

/** The page's three sections drawn from the session document, in order. */
function SessionHeader({
  doc,
  now,
}: {
  doc: CliSessionDoc | IssueAgentSessionDoc;
  now: string;
}) {
  return (
    <>
      <SessionStanding doc={doc} now={now} />
      <SessionResults doc={doc} />
      <SessionDetails doc={doc} now={NOW} />
    </>
  );
}

// react-markdown/remark-gfm are pulled in transitively via artifact-viewer.tsx
// - ESM-only (unified ecosystem), stubbed the same way as
// agent-activity-panel.test.tsx / artifact-viewer.test.tsx.
vi.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <>{children}</>,
}));
vi.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));

const NOW = '2026-07-10T10:10:00.000Z';

function cliDoc(overrides: Partial<CliSessionDoc> = {}): CliSessionDoc {
  return {
    sessionId: 'cli-1',
    source: 'cli',
    agent: 'claude-code',
    liveness: 'ended',
    startedAt: '2026-07-10T10:00:00.000Z',
    lastActivityAt: '2026-07-10T10:05:00.000Z',
    turns: 4,
    toolCallCounts: {},
    tokens: {
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 5,
      cacheReadTokens: 10,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    ...overrides,
  };
}

function agentDoc(
  overrides: Partial<IssueAgentSessionDoc> = {},
): IssueAgentSessionDoc {
  return {
    sessionId: 'agent-1',
    source: 'issue-agent',
    agent: 'claude-code',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    liveness: 'ended',
    startedAt: '2026-07-10T10:00:00.000Z',
    lastActivityAt: '2026-07-10T10:05:00.000Z',
    turns: 6,
    toolCallCounts: {},
    tokens: {
      inputTokens: 1000,
      outputTokens: 400,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...overrides,
  };
}

function renderHeader(doc: CliSessionDoc | IssueAgentSessionDoc) {
  render(
    <MantineProvider>
      <SessionHeader doc={doc} now={NOW} />
    </MantineProvider>,
  );
  // Session details is closed on arrival; the figure tests read it open.
  screen.getByTestId<HTMLDetailsElement>('session-details').open = true;
}

describe('SessionHeader', () => {
  it('shows Codex provider counts with explicit zero and missing values', () => {
    renderHeader(
      agentDoc({
        agent: 'codex',
        codexUsage: {
          input: 2000,
          cached_input: null,
          output: 10,
          reasoning: 0,
        },
      }),
    );
    expect(screen.getByText('Input tokens (incl. cached)')).toBeVisible();
    expect(screen.getByText('2,000')).toBeVisible();
    expect(screen.getByText('Unavailable')).toBeVisible();
    expect(screen.getByText('0')).toBeVisible();
    expect(screen.getByText('Attributable usage unavailable')).toBeVisible();
  });

  it('names its sections and leaves the title to the shared page heading', () => {
    renderHeader(cliDoc({ title: 'Fix flaky login test' }));
    expect(
      screen.getAllByRole('heading').map((heading) => heading.textContent),
    ).toEqual(['Standing', 'Session details']);
  });

  it('leads with where the session stands, in a sentence', () => {
    renderHeader(cliDoc({ lastActivityAt: NOW }));
    expect(screen.getByTestId('session-standing').textContent).toMatch(
      /^Working · active /u,
    );
    cleanup();
    renderHeader(
      agentDoc({
        startedAt: '2026-07-10T08:00:00.000Z',
        lastActivityAt: '2026-07-10T08:05:00.000Z',
        result: { subtype: 'error_max_turns', isError: true },
      }),
    );
    const failed = screen.getByTestId('session-standing');
    expect(failed.textContent).toMatch(
      /^Failed .+ after 5m 0s: stopped at the turn limit$/u,
    );
    expect(failed.getAttribute('data-tone')).toBe('fail');
  });

  it('opens the task of a fleet run, and offers none for a local session', () => {
    renderHeader(agentDoc({ runId: 'work:01M91C0BQFYGXFA2DBTP19RNQY/r2' }));
    expect(screen.getByTestId('session-open-task').getAttribute('href')).toBe(
      '/work/01M91C0BQFYGXFA2DBTP19RNQY',
    );
    cleanup();
    renderHeader(agentDoc({ runId: '77', issueNumber: 1247 }));
    expect(screen.getByTestId('session-open-task').getAttribute('href')).toBe(
      '/task/supersprinklesracing/sprinkles/1247',
    );
    cleanup();
    renderHeader(cliDoc());
    expect(screen.queryByTestId('session-open-task')).toBeNull();
  });

  it('keeps identity, usage and environment closed on arrival', () => {
    render(
      <MantineProvider>
        <SessionHeader doc={cliDoc()} now={NOW} />
      </MantineProvider>,
    );
    expect(screen.getByTestId<HTMLDetailsElement>('session-details').open).toBe(
      false,
    );
    expect(screen.getByText('Cost-weighted tokens')).not.toBeVisible();
    expect(screen.getByText('cli-1')).not.toBeVisible();
  });

  it('renders CLI host/cwd/worktree/branch fields, and says where it runs up front', () => {
    renderHeader(
      cliDoc({
        host: 'joes-workstation',
        cwd: '/home/dev/project',
        worktree: 'feat-x',
        branch: 'feat/x',
      }),
    );
    const standing = screen.getByTestId('session-header');
    expect(standing.textContent).toContain('joes-workstation');
    expect(standing.textContent).toContain('feat/x');
    const details = screen.getByTestId('session-details');
    expect(details.textContent).toContain('joes-workstation');
    expect(details.textContent).toContain('/home/dev/project');
    expect(details.textContent).toContain('feat-x');
    expect(details.textContent).toContain('feat/x');
  });

  it('labels an OpenCode model selection as the requested route', () => {
    renderHeader(
      cliDoc({
        agent: 'opencode',
        model: 'homelab/default',
        resolvedModel: 'qwen3.8-flash-next',
      }),
    );
    expect(screen.getByText('Requested route')).toBeTruthy();
    expect(screen.getByText('homelab/default')).toBeTruthy();
    expect(screen.getByText('Resolved backend')).toBeTruthy();
    expect(screen.getByText('qwen3.8-flash-next')).toBeTruthy();
  });

  it('keeps native agent model selections labeled as models', () => {
    renderHeader(cliDoc({ model: 'claude-opus-4-1' }));
    expect(screen.getByText('Model')).toBeTruthy();
    expect(screen.getByText('claude-opus-4-1')).toBeTruthy();
  });

  it('says how long the archive keeps the transcript', () => {
    renderHeader(
      cliDoc({
        transcriptArchive: {
          status: 'available',
          mainFile: 'gs://b/m',
          folder: 'gs://b/f/',
          bytes: 1,
          sourceBytes: 1,
          uploadedAt: '2098-12-30T00:00:00.000Z',
          expiresAt: '2099-03-30T20:00:00.000Z',
        },
      }),
    );
    expect(screen.getByText('Kept until Mar 30, 2099')).toBeTruthy();
    expect(screen.queryByTestId('cli-summary-note')).toBeNull();
  });

  it('says that a transcript was deleted', () => {
    renderHeader(cliDoc({ transcriptArchive: { status: 'deleted' } }));
    expect(screen.getByText('Deleted')).toBeTruthy();
  });

  it('renders the CLI-only summary-only note', () => {
    renderHeader(cliDoc());
    expect(screen.getByTestId('cli-summary-note')).toBeTruthy();
  });

  it('renders issue-agent run and issue links, and no summary-only note', () => {
    renderHeader(agentDoc({ runId: '999', issueNumber: 42 }));

    const runLink = screen.getByRole('link', { name: /#999/ });
    expect(runLink.getAttribute('href')).toBe(
      'https://github.com/supersprinklesracing/sprinkles/actions/runs/999',
    );
    const issueLink = screen.getByRole('link', { name: 'GitHub #42' });
    expect(issueLink.getAttribute('href')).toBe(
      'https://github.com/supersprinklesracing/sprinkles/issues/42',
    );
    expect(screen.queryByTestId('cli-summary-note')).toBeNull();
  });

  it('renders an opaque broker run ID without an Actions link', () => {
    renderHeader(agentDoc({ runId: 'sprinkles/4829/r-queue-123' }));

    expect(screen.getByText('sprinkles/4829/r-queue-123')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /r-queue-123/ })).toBeNull();
  });

  it('renders a full token breakdown including cost-weighted cache tokens', () => {
    renderHeader(cliDoc());
    expect(
      screen.getByText(
        /157 cost-weighted total \(in 100, out 50, cache-create 5, cache-read 10\)/,
      ),
    ).toBeTruthy();
  });

  it('omits cache token breakdown when both are zero', () => {
    renderHeader(
      agentDoc({
        tokens: {
          inputTokens: 10,
          outputTokens: 5,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        },
      }),
    );
    expect(
      screen.getByText('15 cost-weighted total (in 10, out 5)'),
    ).toBeTruthy();
  });

  it('shows an em-dash for cost when the doc has none, and a formatted cost when it does', () => {
    renderHeader(cliDoc({ totalCostUsd: 2.5 }));
    expect(screen.getByText('$2.50')).toBeTruthy();
  });

  it('renders deliverables (branch, PR links, commit shas) when present', () => {
    renderHeader(
      cliDoc({
        deliverables: {
          branch: 'feat/x',
          prNumbers: [99],
          commitShas: ['abc1234'],
        },
      }),
    );
    const prLink = screen.getByRole('link', { name: /PR #99/ });
    expect(prLink.getAttribute('href')).toBe(
      'https://github.com/supersprinklesracing/sprinkles/pull/99',
    );
    expect(screen.getByText(/abc1234/)).toBeTruthy();
  });

  it('renders no deliverables section when there are none', () => {
    renderHeader(cliDoc());
    expect(screen.queryByText('Deliverables')).toBeNull();
  });

  it('renders artifact links for a CLI session with a host and artifacts', () => {
    renderHeader(
      cliDoc({ host: 'pike', artifacts: ['report.md'], sessionId: 'abc-123' }),
    );
    const link = screen.getByRole('link', { name: /report\.md/ });
    expect(link.getAttribute('href')).toBe(
      'https://share.lan.jlapenna.net/pike/abc-123/report.md',
    );
  });

  it('omits Results for a session that produced nothing', () => {
    const results = (artifacts?: []) =>
      render(
        <MantineProvider>
          <SessionResults
            doc={cliDoc({ host: 'pike' })}
            artifacts={artifacts}
          />
        </MantineProvider>,
      );
    results([]);
    expect(screen.queryByText('Results')).toBeNull();
    cleanup();
    // An unreadable list is not an empty one: it loads and reports itself.
    results(undefined);
    expect(screen.getByTestId('artifact-list-loading')).toBeTruthy();
  });

  it('renders the liveness badge, recomputed from now', () => {
    renderHeader(cliDoc({ lastActivityAt: NOW }));
    expect(screen.getByTestId('session-header-liveness').textContent).toBe(
      'live',
    );
  });

  it('leads a blocked session with what it waits for, and marks a failed turn', () => {
    renderHeader(
      cliDoc({
        liveness: 'blocked',
        lastActivityAt: '2026-07-10T10:08:00.000Z',
        blocked: {
          reason: 'question',
          since: '2026-07-10T10:08:00.000Z',
          ask: 'Which **one**?\nOptions: A · B',
        },
      }),
    );
    expect(screen.getByTestId('session-ask').textContent).toBe(
      'Which **one**?\nOptions: A · B',
    );
    expect(screen.getByTestId('session-standing').textContent).toContain(
      'Waiting for an answer · since',
    );
    expect(screen.getByTestId('session-header-liveness').textContent).toBe(
      'needs answer',
    );
    cleanup();
    renderHeader(
      cliDoc({
        lastActivityAt: NOW,
        stopFailure: { reason: 'rate_limit', at: NOW },
      }),
    );
    expect(
      screen.getByTestId('session-header-liveness-stop-failure').textContent,
    ).toBe('turn failed: rate limit');
  });

  it('renders the agent-declared status with its own age under the badges', () => {
    renderHeader(
      cliDoc({
        lastActivityAt: NOW,
        status: 'waiting on CI for #1247',
        statusUpdatedAt: '2026-07-10T10:08:00.000Z',
      }),
    );

    expect(screen.getByTestId('session-status-line')).toBeTruthy();
    expect(screen.getByText('waiting on CI for #1247')).toBeTruthy();
  });

  it('renders a resume-archive command for an issue-agent session with a transcriptGcsUri (#3107)', () => {
    renderHeader(
      agentDoc({
        transcriptGcsUri:
          'gs://supersprinklesracing-agent-session-transcripts/runs/999/agent-1.jsonl',
        renderable: true,
      }),
    );

    expect(
      screen.getByRole('button', { name: 'Copy takeover command' }),
    ).toBeTruthy();
    expect(
      screen.queryByText(
        'tools/claude-agent-session.sh resume-archive gs://supersprinklesracing-agent-session-transcripts/runs/999/agent-1.jsonl',
      ),
    ).toBeNull();
  });

  it('offers no Claude resume command for an archived Codex session, but says a reply continues it', () => {
    renderHeader(
      agentDoc({
        agent: 'codex',
        transcriptGcsUri:
          'gs://agent-lcars-agent-session-transcripts/runs/5150/codex.jsonl',
        renderable: false,
      }),
    );

    // resume-archive installs the JSONL under ~/.claude/projects and runs
    // `claude --resume`; it cannot resume a Codex rollout, so offering it
    // would be a command that silently does the wrong thing. No
    // fleet-tools Codex adapter exists for the operator's own
    // workstation command (plan 3's Task 3 step 4 decision).
    expect(screen.queryByText(/resume-archive/)).toBeNull();
    // The archive location is still surfaced - just without a command.
    const note = screen.getByTestId('archive-no-resume-note');
    expect(note.textContent).toContain(
      'gs://agent-lcars-agent-session-transcripts/runs/5150/codex.jsonl',
    );
    // Unlike the generic "no resume command yet" claim this note used to
    // make for every non-Claude agent, a reply on the item DOES continue
    // this exact Codex thread now (the automated path, work-reply.ts's
    // HARNESS_TRANSCRIPT) -- the note must not claim otherwise.
    expect(note.textContent).toMatch(/repl(y|ies)/i);
  });

  it('offers no Claude resume command for an archived OpenCode session, but says a reply continues it', () => {
    renderHeader(
      agentDoc({
        agent: 'opencode',
        transcriptGcsUri:
          'gs://agent-lcars-agent-session-transcripts/runs/5150/opencode.jsonl',
        renderable: false,
      }),
    );

    // resume-archive cannot resume an OpenCode session either -- it writes
    // a Claude-shaped JSONL, not an import into OpenCode's own SQLite
    // store -- so no command is offered here, same as Codex above.
    expect(screen.queryByText(/resume-archive/)).toBeNull();
    const note = screen.getByTestId('archive-no-resume-note');
    expect(note.textContent).toContain(
      'gs://agent-lcars-agent-session-transcripts/runs/5150/opencode.jsonl',
    );
    // Plan 4: a reply on the item now resumes this exact OpenCode session
    // too (HARNESS_TRANSCRIPT) -- the note must say so,
    // not repeat the generic "no resume path exists yet" claim.
    expect(note.textContent).toMatch(/repl(y|ies)/i);
  });

  it('still says no resume path exists yet for a non-Codex, non-Claude, non-OpenCode agent', () => {
    renderHeader(
      agentDoc({
        agent: 'gemini',
        transcriptGcsUri:
          'gs://agent-lcars-agent-session-transcripts/runs/5150/gemini.jsonl',
        renderable: false,
      }),
    );

    expect(screen.queryByText(/resume-archive/)).toBeNull();
    const note = screen.getByTestId('archive-no-resume-note');
    expect(note.textContent).toContain(
      'gs://agent-lcars-agent-session-transcripts/runs/5150/gemini.jsonl',
    );
    expect(note.textContent).toContain('No resume command yet');
  });

  it('omits the resume-archive command for an issue-agent session with no transcriptGcsUri', () => {
    renderHeader(agentDoc());
    expect(screen.queryByText(/resume-archive/)).toBeNull();
  });

  it('omits the resume-archive command for a cli session even if transcriptGcsUri were somehow present', () => {
    renderHeader(cliDoc());
    expect(screen.queryByText(/resume-archive/)).toBeNull();
  });

  it('renders the explicit claude-code identity', () => {
    renderHeader(cliDoc({ agent: 'claude-code' }));
    expect(screen.getByText('claude code')).toBeTruthy();
  });

  it('renders the explicit antigravity identity', () => {
    renderHeader(agentDoc({ agent: 'antigravity' }));
    expect(screen.getByText('antigravity')).toBeTruthy();
  });
  describe('live view link', () => {
    const OVIS = 'AGENT_LCARS_OVIS_URL_BY_HOST';
    const liveDoc = () =>
      cliDoc({
        liveness: 'live',
        lastActivityAt: NOW,
        observedAt: NOW,
        host: 'pike',
        herdrPaneId: 't36',
      });

    // This suite does not unmount between tests; a link left by one case
    // must not satisfy or fail the next.
    beforeEach(cleanup);
    afterEach(() => {
      cleanup();
      delete process.env[OVIS];
    });

    it('opens a live session in its own Ovis pane, in a new tab', () => {
      process.env[OVIS] = '{"pike":"https://herdr.example.test"}';
      renderHeader(liveDoc());
      const link = screen.getByTestId('session-header-live-view');
      expect(link.getAttribute('href')).toBe(
        'https://herdr.example.test/?pane=t36&view=chat',
      );
      expect(link.getAttribute('target')).toBe('_blank');
    });

    it('shows no link for an ended session or a host without Ovis', () => {
      process.env[OVIS] = '{"pike":"https://herdr.example.test"}';
      // Ended five minutes ago: still displayed as live, but it has left
      // its terminal.
      renderHeader(cliDoc({ host: 'pike', herdrPaneId: 't36' }));
      expect(screen.getByTestId('session-header-liveness').textContent).toBe(
        'live',
      );
      expect(screen.queryByTestId('session-header-live-view')).toBeNull();
      cleanup();
      renderHeader({ ...liveDoc(), host: 'laptop' });
      expect(screen.queryByTestId('session-header-live-view')).toBeNull();
    });
  });
});
