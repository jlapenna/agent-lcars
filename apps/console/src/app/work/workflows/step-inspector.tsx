'use client';

import type { SessionPlan } from '@agent-lcars/telemetry';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';

import { PLAN_PROOF_TONE, StateMark } from '../../ops-primitives';
import { RelativeTime } from '../../relative-time';
import { SessionPlanPanel } from '../../sessions/[id]/session-plan-panel';
import styles from './dependency-graph.module.css';
import type { Attempt, InspectionQuery } from './inspection';
import { planChanges } from './plan-changes';

export function drillLink(
  id: string,
  step: string,
  tab = 'Overview',
  attempt?: number,
  session?: string,
) {
  const url = new URLSearchParams({ id, step, tab });
  if (attempt !== undefined) url.set('attempt', String(attempt));
  if (session) url.set('session', session);
  return '/work/workflows?' + url.toString();
}

function Changes({ title, changes }: { title: string; changes: string[] }) {
  return (
    <details>
      <summary>
        {title} · {changes.length} changes
      </summary>
      {changes.length ? (
        <ul>
          {changes.map((change, i) => (
            <li key={i}>{change}</li>
          ))}
        </ul>
      ) : (
        <div>No visible step or proof changes.</div>
      )}
    </details>
  );
}

// Keep just the last distinct observation while this run and session stay selected.
function useObservedChanges(identity: string, plan?: SessionPlan) {
  const [snapshot, setSnapshot] = useState<{
    identity: string;
    plan?: SessionPlan;
    changes?: string[];
  }>({ identity, plan });
  if (identity !== snapshot.identity) {
    setSnapshot({ identity, plan });
    return undefined;
  }
  if (plan !== snapshot.plan) {
    const changes =
      plan && snapshot.plan ? planChanges(snapshot.plan, plan) : undefined;
    setSnapshot({
      identity,
      plan,
      changes: changes?.length ? changes : plan ? snapshot.changes : undefined,
    });
  }
  return snapshot.changes;
}

const tabs = ['Overview', 'Plan', 'Evidence', 'Session'];
export function StepInspector({
  id,
  current,
  query,
  children,
}: {
  id?: string;
  current: Attempt;
  query?: InspectionQuery;
  children: ReactNode;
}) {
  const { session, plan, attempt, attempts, previous, problem } = current;
  const [tab, setTab] = useState(
    tabs.find((t) => t === query?.tab) ?? 'Overview',
  );
  const observed = useObservedChanges(
    JSON.stringify([current.runId, session?.sessionId]),
    plan,
  );
  const sessionHref = session
    ? '/sessions/' + encodeURIComponent(session.sessionId)
    : undefined;
  const missing = problem ?? 'No plan recorded for this session.';
  const pinned = query?.attempt !== undefined || query?.session !== undefined;
  return (
    <>
      <div className={styles.tabs} role="group" aria-label="Step views">
        {tabs.map((t) => (
          <button
            type="button"
            key={t}
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === 'Overview' ? (
        children
      ) : (
        <>
          {id && (
            <div className={styles.tabs}>
              {attempts.length > 0 && <span>Attempt</span>}
              {attempts.map((n) =>
                n === attempt ? (
                  <strong key={n}>{n}</strong>
                ) : (
                  <Link
                    key={n}
                    scroll={false}
                    prefetch={false}
                    href={drillLink(id, current.key, tab, n)}
                  >
                    {n}
                  </Link>
                ),
              )}
              {pinned && (
                <Link
                  scroll={false}
                  prefetch={false}
                  href={drillLink(id, current.key, tab)}
                >
                  Follow latest
                </Link>
              )}
              {session && (
                <Link
                  prefetch={false}
                  href={drillLink(
                    id,
                    current.key,
                    tab,
                    attempt,
                    session.sessionId,
                  )}
                >
                  Permalink
                </Link>
              )}
            </div>
          )}
          {id && attempts.length === 3 && (attempts[0] ?? 0) > 3 && (
            <div className={styles.meta}>
              Showing the latest three attempts.
            </div>
          )}
          {session && (
            <div className={styles.meta}>
              {session.delegated ? 'Delegated · ' : ''}
              {session.agent} · {session.liveness} ·{' '}
              <RelativeTime iso={session.lastActivityAt} />
            </div>
          )}
          {tab === 'Plan' &&
            (plan ? (
              <>
                <SessionPlanPanel plan={plan} />
                {sessionHref && (
                  <Link href={sessionHref + '#plan'}>Open plan in session</Link>
                )}
              </>
            ) : (
              <div>{missing}</div>
            ))}
          {tab === 'Evidence' && (
            <>
              <strong>Agent-reported proofs</strong>
              <div className={styles.meta}>
                Workflow delivery and acceptance are shown in Overview.
              </div>
              {plan?.proofs?.length ? (
                plan.proofs.map((p, i) => (
                  <div className={styles.proof} key={i}>
                    <StateMark tone={PLAN_PROOF_TONE[p.status]}>
                      {p.status}
                    </StateMark>{' '}
                    {p.label}
                    {p.detail && <div>{p.detail}</div>}
                    {p.path && <code>{p.path}</code>}
                  </div>
                ))
              ) : (
                <div>{plan ? 'No proofs recorded.' : missing}</div>
              )}
            </>
          )}
          {tab === 'Session' && (
            <>
              {current.runId && <code>{current.runId}</code>}
              {problem && <div>{problem}</div>}
              {id && sessionHref && session && (
                <Link href={sessionHref}>
                  Open session · {session.sessionId}
                </Link>
              )}
              {!id && <div>Example session · no live transcript</div>}
              {id && !!current.related?.length && (
                <>
                  <strong>Other sessions in this run</strong>
                  {current.related.map((s) => (
                    <Link
                      scroll={false}
                      prefetch={false}
                      key={s.sessionId}
                      href={drillLink(
                        id,
                        current.key,
                        'Plan',
                        attempt,
                        s.sessionId,
                      )}
                    >
                      {session?.parent === s.sessionId
                        ? 'Parent'
                        : s.parent === session?.sessionId && s.parent
                          ? 'Child'
                          : s.delegated
                            ? 'Delegated'
                            : 'Root'}{' '}
                      · {s.agent} · {s.sessionId}
                    </Link>
                  ))}
                </>
              )}
            </>
          )}
          {tab !== 'Session' && plan && (
            <>
              {previous && attempt && (
                <Changes
                  title={'Since attempt ' + (attempt - 1)}
                  changes={planChanges(previous, plan)}
                />
              )}
              {observed && (
                <Changes title="Last change observed here" changes={observed} />
              )}
              {plan.truncated && (
                <div className={styles.meta}>
                  Only recorded steps are compared.
                </div>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
