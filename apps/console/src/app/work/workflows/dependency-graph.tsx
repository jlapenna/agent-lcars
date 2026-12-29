'use client';

import type { WorkflowPlan, WorkflowResult } from '@agent-lcars/work';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';

import { StateMark } from '../../ops-primitives';
import styles from './dependency-graph.module.css';
import { graphLayout, nodeHeight, preferredStep } from './graph-layout';
import type { Attempt, Inspection, InspectionQuery } from './inspection';
import { drillLink } from './inspection-link';
import { StepInspector } from './step-inspector';
import { tone } from './tone';

type Step = WorkflowPlan['steps'][number];
const labels = {
  success: 'On success',
  merged: 'Merge gate',
  delivered: 'Delivery gate',
  failure: 'On failure',
  settled: 'On settlement',
};
const conditions = {
  success: 'After all prerequisites succeed',
  merged: 'After all prerequisites merge',
  delivered: 'After a verified merge or explicit no-op',
  failure: 'After all settle and at least one fails, is blocked or is canceled',
  settled: 'After all prerequisites settle, including skipped steps',
};
function condition(step: Step) {
  if (!step.needs.length)
    return step.workId ? 'Observe existing Work' : 'No prerequisites';
  return conditions[step.when];
}

type GraphProps = {
  plan: WorkflowPlan;
  results?: WorkflowResult[];
  inspection?: Inspection;
  workflowId?: string;
  query?: InspectionQuery;
  sample?: Attempt;
};
export function DependencyGraph(props: GraphProps) {
  return props.workflowId ? (
    <LiveGraph {...props} workflowId={props.workflowId} />
  ) : (
    <Graph {...props} />
  );
}
function LiveGraph(props: GraphProps & { workflowId: string }) {
  const router = useRouter();
  const [pending, transition] = useTransition();
  function navigate(key: string) {
    transition(() =>
      router.replace(drillLink(props.workflowId, key, 'Overview'), {
        scroll: false,
      }),
    );
  }
  return <Graph {...props} pending={pending} navigate={navigate} />;
}
function Graph({
  plan,
  results,
  inspection,
  workflowId,
  query,
  sample,
  pending,
  navigate,
}: GraphProps & { pending?: boolean; navigate?: (key: string) => void }) {
  const height = inspection?.badges.length ? nodeHeight + 42 : nodeHeight;
  const graph = graphLayout(plan.steps, height);
  const [selection, setSelection] = useState<string>();
  const select = navigate ?? setSelection;
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const states = new Map(results?.map((r) => [r.key, r]));
  const selectedKey =
    inspection?.current?.key ?? selection ?? preferredStep(results);
  const selected =
    graph.nodes.find((n) => n.step.key === selectedKey) ?? graph.nodes[0];
  if (!selected) return null;
  const { step } = selected;
  const current = states.get(step.key);
  const attempt =
    inspection?.current ?? (sample?.key === step.key ? sample : undefined);
  const workId = current?.workId ?? step.workId;
  const next = graph.nodes
    .filter((n) => n.step.needs.includes(step.key))
    .map((n) => n.step.key);
  function neighbors(title: string, keys: string[]) {
    return (
      keys.length > 0 && (
        <div className={styles.related}>
          <strong>{title}</strong>
          {keys.map((key) => {
            const state = states.get(key)?.state;
            return (
              <button
                key={key}
                type="button"
                onClick={() => {
                  select(key);
                  const target = buttons.current.get(key);
                  target?.focus({ preventScroll: true });
                  target?.scrollIntoView?.({
                    block: 'nearest',
                    inline: 'nearest',
                  });
                }}
              >
                <span>{key}</span>
                {state && <StateMark tone={tone(state)}>{state}</StateMark>}
              </button>
            );
          })}
        </div>
      )
    );
  }
  const overview = (
    <>
      {step.prompt && (
        <div>
          {step.prompt.title}
          <div className={styles.meta}>
            {step.prompt.repo} · {step.agent} · Report
          </div>
          <div>{step.prompt.description}</div>
        </div>
      )}
      {step.spec && (
        <div>
          {step.spec.title}
          <div className={styles.meta}>
            {step.spec.target.repo} · {step.spec.pipeline}
          </div>
        </div>
      )}
      <div>{condition(step)}</div>
      {current?.reason && <div className={styles.reason}>{current.reason}</div>}
      {workId && <Link href={'/work/' + workId}>Open Work · {workId}</Link>}
      {workId && current?.mergeCommit && (
        <Link href={'/work/' + workId + '#acceptance-' + current.mergeCommit}>
          Check acceptance evidence
        </Link>
      )}
      {current?.mergeCommit && (
        <div>
          Merged at <code>{current.mergeCommit}</code>
        </div>
      )}
      {neighbors('Requires', step.needs)}
      {neighbors('Leads to', next)}
    </>
  );
  return (
    <section className={styles.graph} aria-label="Step dependencies">
      <div className={styles.heading}>
        <strong>Dependency graph</strong>
        <span>
          {plan.steps.length} {plan.steps.length === 1 ? 'step' : 'steps'} · Up
          to {plan.parallelism} at once
        </span>
      </div>
      {inspection && <div className={styles.meta}>{inspection.summary}</div>}
      <div className={styles.split} aria-busy={pending}>
        <div className={styles.viewport}>
          <div
            className={styles.canvas}
            style={{
              maxWidth: graph.width,
              minWidth: graph.minWidth,
              height: graph.height,
            }}
          >
            <svg
              aria-hidden="true"
              width="100%"
              height={graph.height}
              viewBox={`0 0 ${graph.width} ${graph.height}`}
              preserveAspectRatio="none"
            >
              {graph.edges.map((edge) => (
                <path
                  key={edge.from + ':' + edge.to}
                  d={edge.d}
                  vectorEffect="non-scaling-stroke"
                  data-highlight={
                    edge.from === step.key || edge.to === step.key
                  }
                />
              ))}
            </svg>
            {graph.nodes.map((node) => {
              const item = node.step;
              const state = states.get(item.key)?.state;
              const badge = inspection?.badges.find((b) => b.key === item.key);
              return (
                <button
                  key={item.key}
                  type="button"
                  ref={(el) => {
                    if (el) buttons.current.set(item.key, el);
                    else buttons.current.delete(item.key);
                  }}
                  aria-pressed={item.key === step.key}
                  aria-label={[
                    item.key,
                    state,
                    condition(item),
                    badge?.label,
                    badge?.gates && 'Proofs ' + badge.gates,
                    item.needs.join(', '),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  title={item.key + ' · ' + condition(item)}
                  className={styles.node}
                  data-input={item.needs.length > 0}
                  data-neighbor={
                    step.needs.includes(item.key) || next.includes(item.key)
                  }
                  style={{
                    left: (100 * node.x) / graph.width + '%',
                    top: node.y,
                    width: (100 * graph.nodeWidth) / graph.width + '%',
                    height,
                  }}
                  onClick={() => select(item.key)}
                >
                  <strong>{item.key}</strong>
                  <span>
                    {item.prompt?.repo ??
                      item.spec?.target.repo ??
                      'Linked work'}
                  </span>
                  <span className={styles.status}>
                    {state ? (
                      <StateMark tone={tone(state)}>{state}</StateMark>
                    ) : item.needs.length ? (
                      labels[item.when]
                    ) : (
                      'Root'
                    )}
                    {state &&
                      item.needs.length > 0 &&
                      item.when !== 'success' && (
                        <span>{labels[item.when]}</span>
                      )}
                  </span>
                  {badge && (
                    <>
                      <span className={styles.plan}>{badge.label}</span>
                      <span>{badge.gates && 'Proofs · ' + badge.gates}</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        </div>
        <div
          className={styles.detail}
          role="group"
          aria-live="polite"
          aria-label="Selected step"
        >
          <div className={styles.heading}>
            <strong>{step.key}</strong>
            {current && (
              <StateMark tone={tone(current.state)}>
                {query?.attempt !== undefined ? 'Latest · ' : ''}
                {current.state}
              </StateMark>
            )}
          </div>
          {pending && <span role="status">Loading step…</span>}
          {attempt ? (
            <StepInspector
              key={JSON.stringify([
                attempt.key,
                query?.attempt,
                query?.session,
                query?.tab,
              ])}
              id={workflowId}
              current={attempt}
              query={query}
            >
              {overview}
            </StepInspector>
          ) : (
            overview
          )}
        </div>
      </div>
    </section>
  );
}
