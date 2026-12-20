import { PIPELINES } from '@agent-lcars/work';

import { getWatchedRepos } from '../../lib/github-client';
import { getShuttlebayStatus } from '../../lib/shuttlebay-status';
import { fleetTokenRate, TOKEN_RATE_READ_FAILED } from '../../lib/token-rate';
import { getTokenRateSnapshot } from '../../lib/token-rate-data';
import { consolePage } from '../console-page';
import { FilterToolbar } from '../filter-toolbar';
import { NavSuspense } from '../nav-suspense';
import { PageLoading } from '../page-loading';
import { RunnerAutoscalerStatus } from '../runner-autoscaler-status';
import {
  parseShuttlebayFilters,
  type ShuttlebayFilters,
} from './shuttlebay-view-filters';

async function ShuttlebayBody({ filters, watchedRepos }: ShuttlebayViewProps) {
  const [autoscaler, tokenRateSnapshot] = await Promise.all([
    getShuttlebayStatus(),
    getTokenRateSnapshot(),
  ]);

  return (
    <RunnerAutoscalerStatus
      initial={autoscaler}
      filters={filters}
      tokenRate={fleetTokenRate(tokenRateSnapshot, {
        repo: filters.repo,
        agent: filters.agent,
      })}
      readWarnings={tokenRateSnapshot ? [] : [TOKEN_RATE_READ_FAILED]}
      toolbar={
        // No primary: the mockup gives Shuttlebay none, and the header's
        // live status already says the page updates itself.
        <FilterToolbar
          action="/shuttlebay"
          repo={{ value: filters.repo, repos: watchedRepos }}
          agent={{ value: filters.agent, agents: PIPELINES }}
          window={{
            value: '30m',
            options: SHUTTLEBAY_WINDOWS,
            note: 'Runner telemetry keeps the last 30 minutes',
          }}
          find={{ value: filters.q, placeholder: 'runner lane' }}
        />
      }
    />
  );
}

/**
 * The mockup's window control. Every Shuttlebay readout is live or covers
 * the last 30 minutes (the autoscaler and session windows keep no more), so
 * that is the one choosable window; the longer ones are drawn and say why
 * they cannot be chosen, in a note beside the control, rather than
 * silently showing 30 minutes as 24 hours.
 */
const SHUTTLEBAY_WINDOWS = [
  { value: '30m', label: '30m' },
  ...['1h', '24h', '7d'].map((value) => ({
    value,
    label: value,
    disabled: true,
  })),
];

interface ShuttlebayViewProps {
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  filters: ShuttlebayFilters;
}

interface PageProps {
  searchParams: Promise<{
    repo?: string | string[];
    agent?: string | string[];
    q?: string | string[];
  }>;
}

// Authentication and the uncached Firestore snapshot stream below the
// helper's boundaries; the header is recognizable while the runner
// projection resolves.
export default consolePage<PageProps>({
  current: 'shuttlebay',
  title: 'Shuttlebay',
  loadingRows: 4,
  access: 'admin',
  async render({ route }) {
    const filters = parseShuttlebayFilters(await route.searchParams);
    return {
      subtitle: 'Runner fleet · live runners and queue status',
      body: (
        <NavSuspense fallback={<PageLoading rows={4} header={false} />}>
          <ShuttlebayBody watchedRepos={getWatchedRepos()} filters={filters} />
        </NavSuspense>
      ),
    };
  },
});
