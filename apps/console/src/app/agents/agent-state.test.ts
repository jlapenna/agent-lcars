import type { QueueAdmissionStatus } from '@agent-lcars/orchestrator';
import { describe, expect, it } from 'vitest';

import type { CliSession } from '../../lib/cli-sessions';
import { deriveAgentStates } from './agent-state';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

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

const complete = { cliSessions: [], sessionsComplete: true, now: NOW };

describe('deriveAgentStates', () => {
  it('counts a live run whose task could not be read', () => {
    // liveByPipeline counts broker runs before task projection, so a queued
    // run missing from the drawn list still keeps its agent out of idle.
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      live: { claude: { running: 0, queued: 1 } },
      ...complete,
    });
    expect(claude).toMatchObject({ state: 'queued', queued: 1, running: 0 });
  });

  it('counts each agent’s runs, sessions and day', () => {
    const [claude, codex] = deriveAgentStates({
      pipelines: ['claude', 'codex'],
      live: {
        claude: { running: 1, queued: 1 },
        codex: { running: 0, queued: 1 },
      },
      day: new Map([
        [
          'claude',
          {
            finished: 2,
            failed: 1,
            last: {
              conclusion: 'success' as const,
              updatedAt: '2026-12-20T11:00:00.000Z',
            },
          },
        ],
      ]),
      cliSessions: [
        session({ sessionId: 's1' }),
        session({ sessionId: 's2', liveness: 'ended' }),
      ],
      sessionsComplete: true,
      now: NOW,
    });
    expect(claude).toMatchObject({
      state: 'working',
      running: 1,
      queued: 1,
      sessions: 1,
      lastDay: { finished: 2, failed: 1, last: { conclusion: 'success' } },
    });
    // An agent the day read saw nothing for finished nothing, not "unknown".
    expect(codex).toMatchObject({
      state: 'queued',
      running: 0,
      queued: 1,
      sessions: 0,
      lastDay: { finished: 0, failed: 0 },
    });
  });

  it('counts a partial session read towards the state, not the total', () => {
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      live: {},
      cliSessions: [session({})],
      sessionsComplete: false,
      now: NOW,
    });
    expect(claude).toMatchObject({ state: 'working', sessions: undefined });
  });

  it('does not call an agent idle when a read is missing', () => {
    const [noRuns] = deriveAgentStates({
      pipelines: ['claude'],
      ...complete,
    });
    const [noSessions] = deriveAgentStates({
      pipelines: ['claude'],
      live: {},
      cliSessions: [],
      sessionsComplete: false,
      now: NOW,
    });
    expect(noRuns?.state).toBeUndefined();
    expect(noSessions?.state).toBeUndefined();
  });

  it('puts a provider cooldown ahead of work in hand', () => {
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      live: { claude: { running: 1, queued: 0 } },
      ...complete,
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
      live: {},
      ...complete,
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
    });
    expect(claude?.state).toBe('idle');
    expect(claude?.provider?.cooldownUntil).toBeUndefined();
  });

  it('reads a cooldown from the cooldown records without admission', () => {
    const [claude, codex] = deriveAgentStates({
      pipelines: ['claude', 'codex'],
      live: { claude: { running: 1, queued: 0 } },
      ...complete,
      cooldowns: {
        claude: '2026-12-20T12:30:00.000Z',
        codex: '2026-12-20T11:00:00.000Z',
      },
    });
    expect(claude?.state).toBe('cooling');
    expect(claude?.provider).toBeUndefined();
    expect(codex?.state).toBe('idle');
  });

  it('says unavailable rather than zero when the reads failed', () => {
    const [claude] = deriveAgentStates({
      pipelines: ['claude'],
      cliSessions: [],
      sessionsComplete: false,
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
