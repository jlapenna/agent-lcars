import type { ActionType } from '../lib/action-items';
import {
  type InboxCard,
  inboxCardAgent,
  inboxCardMetadata,
} from './inbox-card';

export type QueueFilter = 'decisions' | 'all' | ActionType;
export type QueueSort = 'priority' | 'newest' | 'oldest';

/** The toolbar's activity window (design/fleet-console.html). It defaults to
 * all, so no pending decision is ever hidden unless asked. */
export const INBOX_WINDOWS = [
  { value: '1h', ms: 3_600_000 },
  { value: '24h', ms: 86_400_000 },
  { value: '7d', ms: 7 * 86_400_000 },
] as const;

export const windowMs = (value: string | undefined): number | undefined =>
  INBOX_WINDOWS.find((option) => option.value === value)?.ms;

/** The Inbox's list: what its toolbar and `GET /inbox` select, in order. */
export function filterInboxCards(
  cards: readonly InboxCard[],
  {
    reason,
    sort,
    find = '',
    agent,
    windowMs: limit,
    isSnoozed,
    now = Date.now(),
  }: {
    reason: QueueFilter;
    sort: QueueSort;
    find?: string;
    agent?: string;
    windowMs?: number;
    isSnoozed: (card: InboxCard) => boolean;
    now?: number;
  },
): InboxCard[] {
  const needle = find.trim().toLowerCase();
  const windowStart = limit === undefined ? undefined : now - limit;
  const updated = (card: InboxCard) =>
    new Date(inboxCardMetadata(card).updatedAt).getTime();
  return cards
    .filter((card) => {
      const meta = inboxCardMetadata(card);
      if (reason === 'decisions' && 'work' in card && card.kind === 'report')
        return false;
      if (isSnoozed(card)) return false;
      if (needle && !meta.search.toLowerCase().includes(needle)) return false;
      if (agent && inboxCardAgent(card) !== agent) return false;
      if (windowStart !== undefined && updated(card) < windowStart)
        return false;
      return (
        reason === 'decisions' ||
        reason === 'all' ||
        meta.actionTypes.some((type) => type === reason)
      );
    })
    .sort((a, b) => {
      if (sort === 'newest') return updated(b) - updated(a);
      if (sort === 'oldest') return updated(a) - updated(b);
      // Equal priority: the one waiting longest first.
      return (
        inboxCardMetadata(a).rank - inboxCardMetadata(b).rank ||
        updated(a) - updated(b)
      );
    });
}
