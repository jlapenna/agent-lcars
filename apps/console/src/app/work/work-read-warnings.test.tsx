import { describe, expect, it } from 'vitest';

import { workReadWarnings } from './work-read-warnings';

describe('workReadWarnings', () => {
  it('is empty once the read completed', () => {
    expect(workReadWarnings({})).toEqual([]);
  });

  it('warns when the read failed', () => {
    expect(
      workReadWarnings({ error: { code: 'INTERNAL', message: 'timeout' } }),
    ).toEqual(['Work API unavailable: timeout']);
  });

  it('warns when a later page failed', () => {
    expect(
      workReadWarnings({
        stoppedOn: { code: 'INTERNAL', message: 'page 3 failed' },
      }),
    ).toEqual(['Work API stopped reading older work: page 3 failed']);
  });

  it('stays silent without the Work grant or a read', () => {
    expect(
      workReadWarnings({ error: { code: 'UNAUTHORIZED', message: 'no' } }),
    ).toEqual([]);
    expect(workReadWarnings(undefined)).toEqual([]);
  });
});
