import type { QueueAdmissionStatus } from '@agent-lcars/orchestrator';
import { describe, expect, it } from 'vitest';

import type { AgentRun } from '../../lib/agent-activity';
import type { CliSession } from '../../lib/cli-sessions';
import { deriveAgentStates } from './agent-state';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

function run(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: 'r',
    repo: { owner: 'octo', name: 'app' },
    pipeline: 'claude',
    status: 'running',
    url: 'https://example.test/r',
    displayTitle: 'Run',
    createdAt: '2026-12-20T11:00:00.000Z',
    updatedAt: '2026-12-20T11:30:00.000Z',
    elapsedSeconds: 60,
    ...overrides,
  };
}

function session(overrides: Partial<CliSession>): CliSession {
  return {
    sessionId: 's',
    agent: 'claude-code',
    liveness: 'live',
    ...overrides,
  } as CliSession;
}

function admission(
  providers: QueueAdmissionStatus['providers'],
): QueueAdmissionStatus {
  return { observedAt: '2026-12-20T11:59:00.000Z', providers };
}

describe('deriveAgentStates', () => {
  it('counts each agent’s runs, sessions and last day', () => {
    const [claude, codex] = deriveAgentStates({
      pipelines: ['claude', 'codex'],
      liveRuns: [
        run({ id: 'a', status: 'running' }),
        run({ id: 'b', status: 'queued' }),
        run({ id: 'c', pipeline: 'codex', status: 'queued' }),
      ],
      recentRuns: [
        run({
          id: 'd',
          status: 'completed',
          conclusion: 'failure',
          updatedAt: '2026-12-20T10:00:00.000Z',
        }),
        run({
          id: 'e',
          status: 'completed',
          conclusion: 'success',
          updatedAt: '2026-12-20T11:00:00.000Z',
        }),
        run({
          id: 'old',
          status: 'completed',
          conclusion: 'failure',
          updatedAt: '2026-12-18T11:00:00.000Z',
        }),
      ],
      cliSessions: [
        session({ sessionId: 's1' }),
        session({ sessionId: 's2', liveness: 'ended' }),
      ],
      now: NOW,
    });
    expect(claude).toMatchObject({
      state: 'working',
      running: 1,
      queued: 1,
      sessions: 1,
      lastDay: { finished: 2, failed: 1 },
    });
    expect(claude?.lastRun?.id).toBe('e');
    expect(codex).toMatchObject({
      state: 'queued',
      running: 0,
      queued: 1,
      sessions: 0,
    });
  });

  it('puts a provider cooldown ahead of work in hand', () => {
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      liveRuns: [run({})],
      recentRuns: [],
      cliSessions: [],
      admission: admission([
        {
          pipeline: 'claude',
          queued: 3,
          eligible: 0,
          deferred: 2,
          liveClaims: 1,
          cooldown: {
            runId: 'r',
            expiresAt: '2026-12-20T12:30:00.000Z',
            observedAt: '2026-12-20T11:50:00.000Z',
          },
        },
      ] as QueueAdmissionStatus['providers']),
      now: NOW,
    });
    expect(claude).toMatchObject({
      state: 'cooling',
      provider: {
        queued: 3,
        deferred: 2,
        liveClaims: 1,
        cooldownUntil: '2026-12-20T12:30:00.000Z',
      },
    });
  });

  it('ignores a cooldown that has already cleared', () => {
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      liveRuns: [],
      recentRuns: [],
      cliSessions: [],
      admission: admission([
        {
          pipeline: 'claude',
          queued: 0,
          eligible: 0,
          deferred: 0,
          liveClaims: 0,
          cooldown: {
            runId: 'r',
            expiresAt: '2026-12-20T11:00:00.000Z',
            observedAt: '2026-12-20T10:00:00.000Z',
          },
        },
      ] as QueueAdmissionStatus['providers']),
      now: NOW,
    });
    expect(claude?.state).toBe('idle');
    expect(claude?.provider?.cooldownUntil).toBeUndefined();
  });

  it('says unavailable rather than zero when the reads failed', () => {
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      now: NOW,
    });
    expect(claude).toMatchObject({
      state: undefined,
      running: undefined,
      queued: undefined,
      sessions: undefined,
      provider: undefined,
      lastDay: undefined,
    });
  });
});
