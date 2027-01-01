import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import { describe, expect, it } from 'vitest';

import { getTranscriptAdapter } from '../transcript-adapter';
import {
  HARNESS_ATTENTION,
  HARNESS_CAPABILITIES,
  HARNESS_LIFECYCLE,
  HARNESS_SUBAGENTS,
  HARNESS_TRANSCRIPT,
  HOST_HARNESSES,
  isHarnessGap,
} from './index';

/** Every value in a record, with the path that reached it. */
function leaves(value: unknown, path: string): [string, unknown][] {
  if (typeof value !== 'object' || value === null) return [[path, value]];
  return Object.entries(value).flatMap(([key, child]) =>
    leaves(child, `${path}.${key}`),
  );
}

describe('harness capability record', () => {
  it.each(Object.entries(HARNESS_CAPABILITIES))(
    'covers every harness in %s',
    (name, facet) => {
      // `cli` describes starting a harness, which LCARS never does to OpenClaw.
      const expected = name === 'cli' ? DISPATCH_PIPELINES : HOST_HARNESSES;
      expect(Object.keys(facet).sort()).toEqual([...expected].sort());
      // An empty name or gap records nothing.
      const blank = leaves(facet, name)
        .filter(
          ([, value]) => value === undefined || value === null || value === '',
        )
        .map(([path]) => path);
      expect(blank).toEqual([]);
    },
  );

  it.each(HOST_HARNESSES)('has a transcript adapter for %s', (pipeline) => {
    const { agent } = HARNESS_TRANSCRIPT[pipeline];
    expect(getTranscriptAdapter(agent)?.agent).toBe(agent);
  });

  it.each(HOST_HARNESSES)(
    'reports start, prompt, tool and stop for %s, and the rest unless it is a gap',
    (pipeline) => {
      const { events, sessionEnd } = HARNESS_LIFECYCLE[pipeline];
      const { permission, question, answered, failedStop } =
        HARNESS_ATTENTION[pipeline];
      const kinds = new Set(
        events.filter((event) => !event.subagent).map((event) => event.kind),
      );
      expect([...kinds].sort()).toEqual(
        [
          'start',
          'prompt',
          'tool',
          'stop',
          ...(isHarnessGap(sessionEnd) ? [] : ['end']),
          ...(isHarnessGap(permission) && isHarnessGap(question)
            ? []
            : ['blocked']),
          ...(failedStop === 'event' ? ['stop-failed'] : []),
          // Claude reports the answer to some prompts only, which is a gap.
          ...(kinds.has('heartbeat') ? ['heartbeat'] : []),
        ].sort(),
      );
      expect(answered !== 'event' || kinds.has('heartbeat')).toBe(true);
    },
  );

  it.each(HOST_HARNESSES)(
    'registers a child event for %s exactly when it collects children',
    (pipeline) => {
      const { collection } = HARNESS_SUBAGENTS[pipeline];
      expect(
        HARNESS_LIFECYCLE[pipeline].events
          .filter((event) => event.subagent)
          .map((event) => event.native),
      ).toEqual(isHarnessGap(collection) ? [] : [collection.event]);
    },
  );
});
