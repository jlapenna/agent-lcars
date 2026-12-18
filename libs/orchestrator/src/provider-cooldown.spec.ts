import { describe, expect, it } from 'vitest';

import {
  CAPACITY_HOLD_MAX_MS,
  endCapacityStreak,
  mergeProviderCooldown,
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

  it('lets the usage API end a Claude limit hold only when the CLI reported its reset', () => {
    expect(providerCooldownForRun(run)?.probeQuota).toBe(true);
    expect(
      providerCooldownForRun({
        ...run,
        result: { ...run.result, message: "You've hit your weekly limit" },
      })?.probeQuota,
    ).toBeUndefined();
    expect(
      providerCooldownForRun({
        ...run,
        result: { ...run.result, summary: 'provider-capacity' },
      })?.probeQuota,
    ).toBeUndefined();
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

  describe('repeated capacity stops', () => {
    const MINUTE = 60_000;
    const start = Date.parse('2026-12-18T06:05:00.000Z');
    const at = (minutes: number) =>
      new Date(start + minutes * MINUTE).toISOString();
    const capacityStop = (minutes: number, pipeline = 'opencode') =>
      providerCooldownForRun({
        ...run,
        runId: `jlapenna/agent-lcars#4084/r${minutes}`,
        pipeline,
        updatedAt: at(minutes),
        result: {
          ok: false,
          summary: 'provider-capacity',
          message:
            'Selected model backend is unreachable. The provider stopped this round before its final message; retained provider failure events: LiteLLM model backend unreachable: HTTP 500: litellm.InternalServerError: InternalServerError: OpenAIException - Connection error.',
        },
      })!;
    const holdMinutes = (record: { observedAt: string; expiresAt: string }) =>
      (Date.parse(record.expiresAt) - Date.parse(record.observedAt)) / MINUTE;

    it('doubles the hold for each stop after the last hold expired, up to six hours', () => {
      // An unreachable backend fails every probe the hourly stall reroute
      // sends it: 15, 30, 60, 120, 240 minutes, then the six-hour ceiling.
      let current = mergeProviderCooldown(undefined, capacityStop(0))!;
      const holds = [holdMinutes(current)];
      for (let index = 0; index < 6; index++) {
        const nextStop = Date.parse(current.expiresAt) + 43 * MINUTE;
        current = mergeProviderCooldown(
          current,
          capacityStop((nextStop - start) / MINUTE),
        )!;
        holds.push(holdMinutes(current));
      }
      expect(holds).toEqual([15, 30, 60, 120, 240, 360, 360]);
      expect(CAPACITY_HOLD_MAX_MS).toBe(360 * MINUTE);
    });

    it('starts over at one probe after a quiet period', () => {
      const previous = {
        ...capacityStop(0),
        expiresAt: at(240),
      };
      const quiet = mergeProviderCooldown(previous, capacityStop(240 + 361))!;
      expect(holdMinutes(quiet)).toBe(15);
    });

    it('keeps a live capacity hold, and its step, through a concurrent stop', () => {
      const first = mergeProviderCooldown(undefined, capacityStop(0))!;
      expect(mergeProviderCooldown(first, capacityStop(5))).toBeUndefined();
      // A 30-minute hold from minute 20; a run claimed before it began stops
      // at minute 40. The hold stands, so the next stop after it steps to 60.
      const escalated = mergeProviderCooldown(first, capacityStop(20))!;
      expect(holdMinutes(escalated)).toBe(30);
      expect(
        mergeProviderCooldown(escalated, capacityStop(40)),
      ).toBeUndefined();
      expect(
        holdMinutes(mergeProviderCooldown(escalated, capacityStop(51))!),
      ).toBe(60);
    });

    it('keeps a capacity hold nested under a longer quota hold, and its step', () => {
      // A 30-minute capacity hold from minute 20, then a longer probeable
      // quota hold at minute 21 keeps it nested.
      const first = mergeProviderCooldown(undefined, capacityStop(0))!;
      const escalated = mergeProviderCooldown(first, capacityStop(20))!;
      const quota = {
        pipeline: 'opencode',
        runId: 'jlapenna/agent-lcars#4084/quota',
        cause: 'provider-limit' as const,
        probeQuota: true as const,
        observedAt: at(21),
        expiresAt: at(180),
      };
      const nested = mergeProviderCooldown(escalated, quota)!;
      expect(nested.expiryOnly).toEqual(escalated);
      // A concurrent capacity stop inside the nested hold changes neither.
      expect(mergeProviderCooldown(nested, capacityStop(36))).toBeUndefined();
      // The next stop after it steps from the nested hold to 60 minutes.
      const next = mergeProviderCooldown(nested, capacityStop(51))!;
      expect(next.probeQuota).toBe(true);
      expect(next.expiresAt).toBe(quota.expiresAt);
      expect(holdMinutes(next.expiryOnly!)).toBe(60);
    });

    it('drops an expired nested capacity hold on success, keeping only a live quota hold', () => {
      const capacity = mergeProviderCooldown(undefined, capacityStop(0))!;
      const quota = {
        pipeline: 'opencode',
        runId: 'jlapenna/agent-lcars#4084/quota',
        cause: 'provider-limit' as const,
        probeQuota: true as const,
        observedAt: at(1),
        expiresAt: at(30),
      };
      const nested = mergeProviderCooldown(capacity, quota)!;
      expect(nested.expiryOnly).toEqual(capacity);
      const success = (minutes: number) => ({
        state: 'finished' as const,
        pipeline: 'opencode',
        updatedAt: at(minutes),
        result: { ok: true, summary: 'report' },
      });
      // The nested capacity hold is still live: nothing changes.
      expect(endCapacityStreak(nested, success(10))).toBeUndefined();
      // Expired under a live quota hold: the quota hold stays without it.
      const { expiryOnly: _nested, ...quotaOnly } = nested;
      expect(endCapacityStreak(nested, success(20))).toEqual({
        next: quotaOnly,
      });
      // Both expired: the record goes, so the next stop starts at one probe.
      expect(endCapacityStreak(nested, success(31))).toEqual({
        next: undefined,
      });
      expect(
        holdMinutes(mergeProviderCooldown(undefined, capacityStop(32))!),
      ).toBe(15);
      // A failure, another provider, or a quota hold alone is not a streak end.
      expect(
        endCapacityStreak(nested, { ...success(31), pipeline: 'codex' }),
      ).toBeUndefined();
      expect(endCapacityStreak(quota, success(31))).toBeUndefined();
    });

    it('escalates only capacity holds of the same provider', () => {
      const limit = providerCooldownForRun({
        ...run,
        pipeline: 'opencode',
        result: { ok: false, summary: 'provider-limit' },
      })!;
      const afterLimit = mergeProviderCooldown(
        limit,
        capacityStop((Date.parse(limit.expiresAt) - start) / MINUTE + 1),
      )!;
      expect(holdMinutes(afterLimit)).toBe(15);
      const other = mergeProviderCooldown(
        capacityStop(0, 'codex'),
        capacityStop(20),
      )!;
      expect(holdMinutes(other)).toBe(15);
    });
  });
});
