import 'server-only';

import { Suspense } from 'react';

import {
  getInboxDecisionSummary,
  inboxDecisionContext,
} from '../lib/inbox-decision-summary';
import { markdownText } from '../lib/markdown-preview';
import { type InboxCard, nativeCardText } from './inbox-card';

export async function InboxDecisionDescription({
  context,
  observedAt,
  fallback,
}: {
  context: string;
  observedAt: Record<string, string>;
  fallback: string;
}) {
  const summary = await getInboxDecisionSummary(context, observedAt);
  return summary?.description ? (
    <span title="AI-generated summary; verify against the original context">
      {markdownText(summary.description)}
    </span>
  ) : (
    <span role="status" aria-label="Decision summary">
      {summary?.pending ? 'Generating summary…' : 'Summary unavailable.'}{' '}
      {fallback}
    </span>
  );
}

/** Server-rendered slot: the queue and its reply controls remain usable while
 * the optional model call is pending. Never ship credentials to the client. */
export function withInboxDecisionSummary(
  card: InboxCard,
  sourceObservations: {
    native: Record<string, string>;
    github: Record<string, string>;
  },
): InboxCard {
  // A waiting session is read in its terminal; nothing here to summarize.
  if ('session' in card) return card;
  const observedAt =
    'work' in card ? sourceObservations.native : sourceObservations.github;
  if (
    'work' in card &&
    card.kind === 'decision' &&
    card.work.state !== 'parked'
  )
    return card;
  const fallback =
    'work' in card
      ? markdownText(nativeCardText(card)).slice(0, 240)
      : 'Read the original context for the decision.';
  return {
    ...card,
    decisionSummary: (
      <Suspense
        fallback={
          <span role="status" aria-label="Decision summary">
            Generating summary… {fallback}
          </span>
        }
      >
        <InboxDecisionDescription
          context={inboxDecisionContext(card)}
          observedAt={observedAt}
          fallback={fallback}
        />
      </Suspense>
    ),
  };
}
