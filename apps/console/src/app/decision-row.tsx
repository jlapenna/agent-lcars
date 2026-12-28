'use client';

import { workRepository } from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';
import { Button, Loader } from '@mantine/core';
import Link from 'next/link';
import type { MouseEvent } from 'react';

import { humanAskFromHandoff, issueHumanAsk } from '../lib/human-ask';
import { markdownText } from '../lib/markdown-preview';
import { repoDisplayName } from '../lib/watched-repo';
import type { BoardCard } from './board-card';
import { DecisionWaiting } from './decision-waiting';
import {
  inboxCardAgent,
  nativeCardText,
  nativeCardTime,
  type NativeDecisionCard,
  type SessionAttentionCard,
  sessionCardAsk,
  sessionCardTitle,
} from './inbox-card';
import { ItemOverflowMenu } from './item-overflow-menu';
import {
  actionTypeMeta,
  queueDisclosureLabels,
  queueReasonFor,
} from './queue-reason';
import { RelativeTime } from './relative-time';

/**
 * The one decision row (docs/console-information-architecture.md, "Rows,
 * tables, panels and status marks"): the Inbox's list draws every decision
 * with it, in its one form, `card`. The list picks the fields by the card it
 * holds:
 *
 * - a GitHub item's decision (`BoardCard`): its reason, ask, reference,
 *   agent, wait, author, CI signal and hidden label count, a loader while
 *   its detail loads, and the item menu with its snooze (mute).
 * - a native work item's decision or report (`NativeDecisionCard`): its
 *   reason, ask, reference, pipeline and wait or settle time, with Snooze
 *   (Dismiss for a report).
 * - a local session blocked on a dialog (`SessionAttentionCard`): its
 *   reason, title, question or status line, repository or host, harness, host and wait,
 *   with Snooze. It is answered in its terminal, so its action is Open.
 *
 * A client component: the Inbox's keyboard selection, `/` and live refresh
 * live in `queue-workspace.tsx`, which drives `selected`, `loading` and the
 * callbacks.
 */
export type DecisionRowProps =
  | {
      card: BoardCard;
      href: string;
      selected: boolean;
      loading?: boolean;
      muted?: boolean;
      onNavigate?: () => void;
      onToggleMute?: () => void;
    }
  | {
      card: NativeDecisionCard;
      href: string;
      selected: boolean;
      onNavigate: () => void;
      onSnooze?: () => void;
    }
  | {
      card: SessionAttentionCard;
      href: string;
      selected: boolean;
      onNavigate: () => void;
      onSnooze?: () => void;
    };

export function DecisionRow(props: DecisionRowProps) {
  if ('session' in props.card)
    return (
      <SessionDecision
        {...(props as Extract<
          DecisionRowProps,
          { card: SessionAttentionCard }
        >)}
      />
    );
  return 'work' in props.card ? (
    <NativeDecision
      {...(props as Extract<DecisionRowProps, { card: NativeDecisionCard }>)}
    />
  ) : (
    <GithubDecision
      {...(props as Extract<DecisionRowProps, { card: BoardCard }>)}
    />
  );
}

function GithubDecision({
  card,
  href,
  selected,
  loading,
  muted,
  onNavigate,
  onToggleMute,
}: Extract<DecisionRowProps, { card: BoardCard }>) {
  const { item } = card;
  const reason = queueReasonFor(item);
  const agent = inboxCardAgent(card);
  const hiddenLabels = queueDisclosureLabels(item);
  const ask = issueHumanAsk(item);
  const preview = ask ? markdownText(ask) : card.decisionSummary;
  const handleNavigate = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    onNavigate?.();
  };

  return (
    <div
      className="decision-row"
      data-selected={selected ? '' : undefined}
      data-loading={loading ? '' : undefined}
      data-reason={reason?.type}
      data-testid={`queue-row-${item.number}`}
    >
      <Link
        href={href}
        scroll={false}
        className="decision-row__link"
        aria-current={selected ? 'true' : undefined}
        aria-busy={loading || undefined}
        onClick={handleNavigate}
      >
        <div className="decision-row__text">
          <div className="ops-inbox__kind">{reason?.label ?? 'Decision'}</div>
          <span
            className="ops-inbox__title decision-row__title"
            title={item.title}
          >
            {item.title}
          </span>
          {preview && <span className="decision-row__question">{preview}</span>}
          <div className="ops-inbox__meta">
            <span className="ops-ref">
              {repoDisplayName(item.repo)} {item.kind === 'pr' ? 'PR ' : ''}#
              {item.number}
            </span>
            {agent && <span>{agent}</span>}
            <DecisionWaiting since={item.decisionSince ?? item.updatedAt} />
            {item.author && <span>by {item.author}</span>}
            {item.ciRunning && (
              <span
                className="decision-row-signal"
                role="status"
                aria-label="CI running"
                title="CI running"
              >
                <span aria-hidden="true" />
              </span>
            )}
            {hiddenLabels.length > 0 && (
              <span
                className="decision-label-count"
                aria-label={`${hiddenLabels.length} labels shown in detail`}
              >
                +{hiddenLabels.length}
              </span>
            )}
          </div>
        </div>
        {loading ? (
          <Loader
            size={16}
            className="decision-row__loader"
            aria-label="Loading item details"
          />
        ) : (
          <span
            className="ops-row-action decision-row__respond"
            aria-hidden="true"
          >
            Respond
          </span>
        )}
      </Link>

      <div className="decision-row__overflow">
        <ItemOverflowMenu
          item={item}
          muted={muted}
          onToggleMute={onToggleMute}
        />
      </div>
    </div>
  );
}

function NativeDecision({
  card,
  href,
  selected,
  onNavigate,
  onSnooze,
}: Extract<DecisionRowProps, { card: NativeDecisionCard }>) {
  const { work } = card;
  const report = card.kind === 'report';
  const reason = report ? 'report-ready' : 'needs-human';
  const original = nativeCardText(card);
  const ask = report ? undefined : humanAskFromHandoff(original);
  return (
    <div
      className="decision-row decision-row--native"
      data-selected={selected ? '' : undefined}
      data-reason={reason}
      data-testid={`queue-row-${work.id}`}
    >
      <Link
        href={href}
        scroll={false}
        className="decision-row__link"
        aria-current={selected ? 'true' : undefined}
        onClick={onNavigate}
      >
        <div className="decision-row__text">
          <div className="ops-inbox__kind">{actionTypeMeta(reason).label}</div>
          <span className="ops-inbox__title decision-row__title">
            {workTitle(work)}
          </span>
          <span className="decision-row__question">
            {ask
              ? markdownText(ask)
              : (card.decisionSummary ?? markdownText(original).slice(0, 240))}
          </span>
          <div className="ops-inbox__meta">
            <span className="ops-ref">
              {workRepository(work.spec)} / {work.id}
            </span>
            <span>{work.spec.pipeline}</span>
            {report ? (
              <span>
                settled <RelativeTime iso={nativeCardTime(card)} />
              </span>
            ) : (
              <DecisionWaiting since={work.updatedAt} />
            )}
          </div>
        </div>
        <span
          className="ops-row-action decision-row__respond"
          aria-hidden="true"
        >
          {report ? 'Read' : 'Respond'}
        </span>
      </Link>
      {onSnooze && (
        <Button
          className="decision-row__snooze"
          variant="subtle"
          size="compact-xs"
          aria-label={`${report ? 'Dismiss' : 'Snooze'} ${workTitle(work)}`}
          onClick={onSnooze}
        >
          {report ? 'Dismiss' : 'Snooze'}
        </Button>
      )}
    </div>
  );
}

function SessionDecision({
  card,
  href,
  selected,
  onNavigate,
  onSnooze,
}: Extract<DecisionRowProps, { card: SessionAttentionCard }>) {
  const { session } = card;
  const title = sessionCardTitle(card);
  const preview = sessionCardAsk(card) ?? session.status;
  const agent = inboxCardAgent(card);
  return (
    <div
      className="decision-row decision-row--native"
      data-selected={selected ? '' : undefined}
      data-reason="session-blocked"
      data-testid={`queue-row-session-${session.sessionId}`}
    >
      <Link
        href={href}
        scroll={false}
        className="decision-row__link"
        aria-current={selected ? 'true' : undefined}
        onClick={onNavigate}
      >
        <div className="decision-row__text">
          <div className="ops-inbox__kind">
            {actionTypeMeta('session-blocked').label}
          </div>
          <span className="ops-inbox__title decision-row__title" title={title}>
            {title}
          </span>
          {preview && <span className="decision-row__question">{preview}</span>}
          <div className="ops-inbox__meta">
            <span className="ops-ref">
              {session.repo ? repoDisplayName(session.repo) : card.host}
            </span>
            {agent && <span>{agent}</span>}
            {session.repo && <span>{card.host}</span>}
            <DecisionWaiting since={card.since} />
          </div>
        </div>
        <span
          className="ops-row-action decision-row__respond"
          aria-hidden="true"
        >
          Open
        </span>
      </Link>
      {onSnooze && (
        <Button
          className="decision-row__snooze"
          variant="subtle"
          size="compact-xs"
          aria-label={`Snooze ${title}`}
          onClick={onSnooze}
        >
          Snooze
        </Button>
      )}
    </div>
  );
}
