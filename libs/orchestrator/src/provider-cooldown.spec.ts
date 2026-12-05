import { describe, expect, it } from 'vitest';

import {
  providerAdmitsProbe,
  providerCooldownAfterRun,
  providerCooldownForRun,
  providerIsCoolingDown,
  shouldWriteProviderCooldown,
} from './provider-cooldown';

const run = {
  runId: 'work:quota/r1',
  state: 'finished' as const,
  pipeline: 'claude',
  updatedAt: '2026-09-12T01:00:00.000Z',
  result: {
    ok: false,
    summary: 'provider-limit',
    message: "You've hit your weekly limit · resets Sep 13, 12am (UTC)",
  },
};

const PROVIDER_FAILURE_PREFIX =
  'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ';

describe('provider quota holds', () => {
  it('never derives a cooldown from an unclassified failure, even with quota text', () => {
    for (const pipeline of ['claude', 'codex']) {
      expect(
        providerCooldownForRun({
          ...run,
          pipeline,
          result: { ...run.result, summary: 'no-deliverable' },
        }),
      ).toBeUndefined();
    }
  });

  it.each([
    ['Sep 13, 12am', '2026-09-13T00:00:00.000Z'],
    ['12am', '2026-09-13T00:00:00.000Z'],
    ['1:30pm', '2026-09-12T13:30:00.000Z'],
    ['Sep 30, 12am', '2026-09-12T01:15:00.000Z'],
    ['Feb 30, 12am', '2026-09-12T01:15:00.000Z'],
    ['25am', '2026-09-12T01:15:00.000Z'],
  ])('bounds the reported UTC reset %s', (reset, expiresAt) => {
    expect(
      providerCooldownForRun({
        ...run,
        result: {
          ...run.result,
          message: `You've hit your weekly limit · resets ${reset} (UTC)`,
        },
      })?.expiresAt,
    ).toBe(expiresAt);
  });

  it('resolves a reset across the year boundary', () => {
    expect(
      providerCooldownForRun({
        ...run,
        updatedAt: '2026-12-31T22:00:00.000Z',
        result: {
          ...run.result,
          message: "You've hit your weekly limit · resets Jan 1, 12am (UTC)",
        },
      })?.expiresAt,
    ).toBe('2027-01-01T00:00:00.000Z');
  });

  it.each([
    [
      `${PROVIDER_FAILURE_PREFIX}You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM (UTC).`,
      '2026-11-09T01:00:00.000Z',
      '2026-11-11T06:48:00.000Z',
    ],
    [
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Jan 1st, 2027 12:00 AM (UTC).`,
      '2026-12-31T22:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
    ],
    [
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Jan 2nd, 2027 12:30 PM (UTC).`,
      '2026-12-31T22:00:00.000Z',
      '2027-01-02T12:30:00.000Z',
    ],
    [
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Jan 3rd, 2027 11:59 PM (UTC).`,
      '2026-12-31T22:00:00.000Z',
      '2027-01-03T23:59:00.000Z',
    ],
    [
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Nov 9, 2026 6:48 AM (UTC).`,
      '2026-11-09T01:00:00.000Z',
      '2026-11-09T06:48:00.000Z',
    ],
    [
      `${PROVIDER_FAILURE_PREFIX}You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM (UTC).\nYou’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM (UTC).`,
      '2026-11-09T01:00:00.000Z',
      '2026-11-11T06:48:00.000Z',
    ],
    [
      `${PROVIDER_FAILURE_PREFIX}Reconnecting... 2/5 (stream error: try again at Nov 14th, 2026 6:48 AM (UTC).)\nYou've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM (UTC).`,
      '2026-11-09T01:00:00.000Z',
      '2026-11-11T06:48:00.000Z',
    ],
  ])(
    'uses a runner-captured Codex CLI UTC reset (%s)',
    (message, updatedAt, expiresAt) => {
      expect(
        providerCooldownForRun({
          ...run,
          pipeline: 'codex',
          updatedAt,
          result: { ok: false, summary: 'provider-limit', message },
        })?.expiresAt,
      ).toBe(expiresAt);
    },
  );

  it.each([
    [
      'assistant final-message banner without CLI failure envelope',
      "You've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM.",
    ],
    [
      'assistant final-message banner quoting literal (UTC) without CLI failure envelope',
      "You've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM (UTC).",
    ],
    [
      'zone-less full date',
      `${PROVIDER_FAILURE_PREFIX}You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM.`,
    ],
    [
      'non-UTC zone',
      `${PROVIDER_FAILURE_PREFIX}You’ve hit your usage limit. Try again at Nov 11th, 2026 6:48 AM (PST).`,
    ],
    [
      'date-less same-day time',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at 6:48 AM (UTC).`,
    ],
    [
      'expired instant',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Nov 9th, 2026 1:00 AM (UTC).`,
    ],
    [
      'past MAX_RESET_MS',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Nov 16th, 2026 1:01 AM (UTC).`,
    ],
    [
      'invalid calendar date',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Feb 30th, 2026 6:48 AM (UTC).`,
    ],
    [
      'invalid month',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Foo 11th, 2026 6:48 AM (UTC).`,
    ],
    [
      'zero hour',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Nov 11th, 2026 0:30 AM (UTC).`,
    ],
    [
      '24-hour clock value',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Nov 11th, 2026 13:00 PM (UTC).`,
    ],
    [
      'conflicting duplicate events',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM (UTC).\nYou've hit your usage limit. Try again at Nov 11th, 2026 6:49 AM (UTC).`,
    ],
    [
      'mixed zoned and zone-less events',
      `${PROVIDER_FAILURE_PREFIX}You've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM (UTC).\nYou've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM.`,
    ],
    [
      'only quoted by a retry notice before a reset-less quota event',
      `${PROVIDER_FAILURE_PREFIX}Reconnecting... 2/5 (You've hit your usage limit. Try again at Nov 11th, 2026 6:48 AM (UTC).)\nReconnecting... 3/5 (try again at Nov 12th, 2026 6:48 AM.)\nYou've hit your usage limit (usage_limit_reached). Upgrade to Pro or try again later.`,
    ],
  ])(
    'falls back to a bounded probe when Codex reset is %s',
    (_label, message) => {
      expect(
        providerCooldownForRun({
          ...run,
          pipeline: 'codex',
          updatedAt: '2026-11-09T01:00:00.000Z',
          result: { ok: false, summary: 'provider-limit', message },
        })?.expiresAt,
      ).toBe('2026-11-09T01:15:00.000Z');
    },
  );

  it('uses a bounded probe for an explicit provider-limit without a known reset', () => {
    expect(
      providerCooldownForRun({
        ...run,
        pipeline: 'opencode',
        result: { ok: false, summary: 'provider-limit' },
      })?.expiresAt,
    ).toBe('2026-09-12T01:15:00.000Z');
  });

  it.each(['claude', 'codex', 'opencode'])(
    'holds %s for one bounded probe after a model-capacity stop',
    (pipeline) => {
      expect(
        providerCooldownForRun({
          ...run,
          pipeline,
          result: {
            ok: false,
            summary: 'provider-capacity',
            message:
              'Selected model is at capacity. Provider failure: Selected model is at capacity. Please try a different model. resets Sep 13, 12am (UTC)',
          },
        })?.expiresAt,
      ).toBe('2026-09-12T01:15:00.000Z');
    },
  );

  it('does not turn other failures or successful artifacts into provider holds', () => {
    expect(
      providerCooldownForRun({
        ...run,
        result: { ok: false, summary: 'agent-timeout' },
      }),
    ).toBeUndefined();
    expect(
      providerCooldownForRun({ ...run, result: { ...run.result, ok: true } }),
    ).toBeUndefined();
  });

  describe('Antigravity relative reset', () => {
    const agyEvent = (reset: string) =>
      `RESOURCE_EXHAUSTED: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${reset}.`;
    const agyRun = (message: string) => ({
      ...run,
      pipeline: 'agy',
      result: { ok: false, summary: 'provider-limit', message },
    });

    it.each([
      ['104h8m21s', '2026-09-16T09:08:21.000Z'],
      ['45m', '2026-09-12T01:45:00.000Z'],
      ['30s', '2026-09-12T01:00:30.000Z'],
    ])('holds agy until the reported reset %s', (reset, expiresAt) => {
      expect(
        providerCooldownForRun(
          agyRun(`${PROVIDER_FAILURE_PREFIX}${agyEvent(reset)}`),
        )?.expiresAt,
      ).toBe(expiresAt);
    });

    it('accepts repeated events that agree on the reset', () => {
      expect(
        providerCooldownForRun(
          agyRun(
            `${PROVIDER_FAILURE_PREFIX}${agyEvent('2h')}\n${agyEvent('2h')}`,
          ),
        )?.expiresAt,
      ).toBe('2026-09-12T03:00:00.000Z');
    });

    it.each([
      [
        'an assistant message outside the runner envelope',
        agyEvent('104h8m21s'),
      ],
      [
        'a reset quoted outside a retained provider event',
        `${PROVIDER_FAILURE_PREFIX}tool output: Resets in 104h8m21s.`,
      ],
      [
        'disagreeing resets',
        `${PROVIDER_FAILURE_PREFIX}${agyEvent('2h')}\n${agyEvent('3h')}`,
      ],
      [
        'a reset past the seven-day bound',
        `${PROVIDER_FAILURE_PREFIX}${agyEvent('169h')}`,
      ],
      [
        'an out-of-range component',
        `${PROVIDER_FAILURE_PREFIX}${agyEvent('1h75m')}`,
      ],
    ])('keeps the bounded probe for %s', (_label, message) => {
      expect(providerCooldownForRun(agyRun(message))?.expiresAt).toBe(
        '2026-09-12T01:15:00.000Z',
      );
    });

    it('does not apply the agy reset to another pipeline', () => {
      expect(
        providerCooldownForRun({
          ...agyRun(`${PROVIDER_FAILURE_PREFIX}${agyEvent('104h')}`),
          pipeline: 'opencode',
        })?.expiresAt,
      ).toBe('2026-09-12T01:15:00.000Z');
    });
  });

  it('expires at the deadline and fails open on malformed hold metadata', () => {
    const cooldown = providerCooldownForRun(run);
    expect(providerIsCoolingDown(cooldown, run.updatedAt)).toBe(true);
    expect(providerIsCoolingDown(cooldown, '2026-09-13T00:00:00.000Z')).toBe(
      false,
    );
    expect(providerIsCoolingDown({ expiresAt: 'invalid' }, run.updatedAt)).toBe(
      false,
    );
    expect(providerIsCoolingDown(undefined, run.updatedAt)).toBe(false);
  });

  it('never shortens an active hold, while allowing extensions and expired replacements', () => {
    const activeLong = {
      pipeline: 'codex',
      runId: 'work:quota/r1',
      observedAt: '2026-11-09T01:00:00.000Z',
      expiresAt: '2026-11-11T06:48:00.000Z',
    };
    const shorterProbe = {
      pipeline: 'codex',
      runId: 'work:quota/r2',
      observedAt: '2026-11-09T01:01:00.000Z',
      expiresAt: '2026-11-09T01:16:00.000Z',
    };
    const longerReset = {
      pipeline: 'codex',
      runId: 'work:quota/r3',
      observedAt: '2026-11-09T01:02:00.000Z',
      expiresAt: '2026-11-12T06:48:00.000Z',
    };
    const afterExpiry = {
      pipeline: 'codex',
      runId: 'work:quota/r4',
      observedAt: '2026-11-11T06:48:00.000Z',
      expiresAt: '2026-11-11T07:03:00.000Z',
    };
    expect(shouldWriteProviderCooldown(undefined, shorterProbe)).toBe(true);
    expect(shouldWriteProviderCooldown(activeLong, shorterProbe)).toBe(false);
    expect(shouldWriteProviderCooldown(shorterProbe, activeLong)).toBe(true);
    expect(shouldWriteProviderCooldown(activeLong, longerReset)).toBe(true);
    expect(shouldWriteProviderCooldown(activeLong, afterExpiry)).toBe(true);
  });

  describe('probing a hold that runs to a reported reset', () => {
    const hold = {
      pipeline: 'claude',
      runId: 'work:quota/r1',
      observedAt: '2026-09-12T01:00:00.000Z',
      expiresAt: '2026-09-13T00:00:00.000Z',
    };

    it('admits a probe an hour after the report, then an hour after each probe', () => {
      expect(providerAdmitsProbe(hold, '2026-09-12T01:59:59.999Z')).toBe(false);
      expect(providerAdmitsProbe(hold, '2026-09-12T02:00:00.000Z')).toBe(true);
      const probed = { ...hold, probedAt: '2026-09-12T02:00:00.000Z' };
      expect(providerAdmitsProbe(probed, '2026-09-12T02:59:59.999Z')).toBe(
        false,
      );
      expect(providerAdmitsProbe(probed, '2026-09-12T03:00:00.000Z')).toBe(
        true,
      );
    });

    it('never probes a hold that has ended or that is shorter than the probe interval', () => {
      expect(providerAdmitsProbe(undefined, '2026-09-12T03:00:00.000Z')).toBe(
        false,
      );
      expect(providerAdmitsProbe(hold, '2026-09-13T00:00:00.000Z')).toBe(false);
      const short = { ...hold, expiresAt: '2026-09-12T01:15:00.000Z' };
      expect(providerAdmitsProbe(short, '2026-09-12T01:14:59.999Z')).toBe(
        false,
      );
    });

    const probe = {
      runId: 'octo/example#7/r1',
      state: 'finished' as const,
      pipeline: 'claude',
      updatedAt: '2026-09-12T02:10:00.000Z',
      result: { ok: true },
      queue: {
        state: 'claimed' as const,
        claimedAt: '2026-09-12T02:00:00.000Z',
      },
    };

    it('ends the hold when a run claimed during it finishes without a limit', () => {
      expect(providerCooldownAfterRun(hold, probe)).toBeNull();
    });

    it('leaves the hold when the finished run was claimed before it, failed, or the hold has ended', () => {
      expect(
        providerCooldownAfterRun(hold, {
          ...probe,
          queue: { state: 'claimed', claimedAt: '2026-09-12T00:50:00.000Z' },
        }),
      ).toBeUndefined();
      expect(
        providerCooldownAfterRun(hold, {
          ...probe,
          result: { ok: false, summary: 'agent-failed' },
        }),
      ).toBeUndefined();
      expect(
        providerCooldownAfterRun(hold, {
          ...probe,
          updatedAt: '2026-09-13T00:00:00.000Z',
        }),
      ).toBeUndefined();
      expect(providerCooldownAfterRun(undefined, probe)).toBeUndefined();
    });

    it('restores the hold from a probe that is still limited, without shortening it', () => {
      const limited = { ...probe, result: run.result };
      expect(providerCooldownAfterRun(hold, limited)).toEqual({
        pipeline: 'claude',
        runId: probe.runId,
        observedAt: probe.updatedAt,
        expiresAt: hold.expiresAt,
      });
      expect(
        providerCooldownAfterRun(hold, {
          ...limited,
          result: { ...run.result, message: 'quota unavailable' },
        }),
      ).toBeUndefined();
    });
  });
});
