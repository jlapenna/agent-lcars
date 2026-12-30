import {
  defaultAgentEventPublisher,
  routeAgentEventToSubscriptions,
} from '@/lib/agent-event-routing';
import { agentEventSubscriptionStore } from '@/lib/agent-event-store';
import { artifactStore } from '@/lib/artifacts-store';
import {
  hookDeliveryStore,
  HookRateLimiter,
  hookSourceRegistry,
  receiveHookEvent,
} from '@/lib/hook-event-source';
import { createOrchestratorRuntime } from '@/lib/orchestrator-runtime';
import { queueWorkEventResume } from '@/lib/work-event-resume';

const limiter = new HookRateLimiter();

/** A registered service's signed event (#3849); see OPERATIONS.md for the
 * publisher contract. The auth proxy's matcher skips this path. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ name: string }> },
): Promise<Response> {
  const { name } = await params;
  return receiveHookEvent(request, name, {
    registry: hookSourceRegistry,
    deliveries: hookDeliveryStore,
    limiter,
    now: Date.now,
    subscriptions: agentEventSubscriptionStore,
    markFeedback: (watchKey, at) =>
      artifactStore.markActivity(watchKey, 'feedbackAt', at),
    route: async (event, candidates) => {
      const runtime = createOrchestratorRuntime();
      const routed = await routeAgentEventToSubscriptions(event, candidates, {
        store: agentEventSubscriptionStore,
        publisher: defaultAgentEventPublisher,
        resumeWork: queueWorkEventResume(runtime.orchestrator),
      });
      // A queued resume is durable; draining only starts it sooner.
      if (routed.deliveries.some((d) => d.outcome === 'resume-queued'))
        await runtime.drain().catch(() => undefined);
      return routed.deliveries.filter(
        (d) => d.outcome === 'published' || d.outcome === 'resume-queued',
      ).length;
    },
  });
}
