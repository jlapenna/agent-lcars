import { beforeEach, describe, expect, it, vi } from 'vitest';

const { context, listFor } = vi.hoisted(() => ({
  context: vi.fn(),
  listFor: vi.fn(),
}));
vi.mock('./work/context', () => ({ context }));
vi.mock('../lib/repository-jobs-runtime', () => ({
  repositoryJobs: () => ({ listFor }),
}));

import {
  bridgeJobRegistry,
  JOB_REGISTRY_UNAVAILABLE,
} from './job-registry-warning';

const gooseOperator = {
  principal: { scopes: new Set(['work.operator']), pipelines: ['goose'] },
  runtime: {},
};

describe('bridgeJobRegistry', () => {
  beforeEach(() => {
    context.mockReset();
    listFor.mockReset();
  });

  it('warns when the job registry read fails', async () => {
    context.mockResolvedValue(gooseOperator);
    listFor.mockRejectedValue(new Error('firestore down'));
    expect(await bridgeJobRegistry()).toEqual({
      warning: JOB_REGISTRY_UNAVAILABLE,
    });
  });

  it('reads nothing when the Work context cannot name the login', async () => {
    context.mockRejectedValue(new Error('no runtime'));
    expect(await bridgeJobRegistry()).toEqual({});
    expect(listFor).not.toHaveBeenCalled();
  });

  it('counts the registry when it reads, without a warning', async () => {
    context.mockResolvedValue(gooseOperator);
    listFor.mockResolvedValue([
      { id: 'a', enabled: true },
      { id: 'b', enabled: false, error: 'bad source' },
      { id: 'c', enabled: true },
    ]);
    expect(await bridgeJobRegistry()).toEqual({
      jobs: { registered: 3, enabled: 2, sourceIssues: 1 },
    });
    expect(listFor).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for a login that cannot open Jobs', async () => {
    for (const principal of [
      { scopes: new Set(['work.operator']), pipelines: ['claude'] },
      { scopes: new Set(['work.viewer']), pipelines: ['goose'] },
      undefined,
    ]) {
      context.mockResolvedValue({ principal, runtime: {} });
      expect(await bridgeJobRegistry()).toEqual({ jobs: 'unauthorized' });
    }
    expect(listFor).not.toHaveBeenCalled();
  });
});
