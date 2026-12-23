'use client';

import type { WorkflowPlan, WorkflowResult } from '@agent-lcars/work';
import Link from 'next/link';
import { useRef, useState } from 'react';

import { StateMark } from '../../ops-primitives';
import styles from './dependency-graph.module.css';
import { graphLayout, nodeHeight } from './graph-layout';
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

export function DependencyGraph({
  plan,
  results,
}: {
  plan: WorkflowPlan;
  results?: WorkflowResult[];
}) {
  const graph = graphLayout(plan.steps);
  const [selection, select] = useState<string>();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const states = new Map(results?.map((r) => [r.key, r]));
  const first =
    results?.find((r) => ['blocked', 'failed', 'parked'].includes(r.state)) ??
    results?.find((r) => r.state === 'waiting');
  const selected =
    graph.nodes.find((n) => n.step.key === (selection ?? first?.key)) ??
    graph.nodes[0];
  if (!selected) return null;
  const { step } = selected;
  const current = states.get(step.key);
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
  return (
    <section className={styles.graph} aria-label="Step dependencies">
      <div className={styles.heading}>
        <strong>Dependency graph</strong>
        <span>
          {plan.steps.length} {plan.steps.length === 1 ? 'step' : 'steps'} · Up
          to {plan.parallelism} at once
        </span>
      </div>
      <div className={styles.split}>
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
                    height: nodeHeight,
                  }}
                  onClick={() => select(item.key)}
                >
                  <strong>{item.key}</strong>
                  <span>{item.spec?.target.repo ?? 'Linked work'}</span>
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
              <StateMark tone={tone(current.state)}>{current.state}</StateMark>
            )}
          </div>
          {step.spec && (
            <div>
              {step.spec.title}
              <div className={styles.meta}>
                {step.spec.target.repo} · {step.spec.pipeline}
              </div>
            </div>
          )}
          <div>{condition(step)}</div>
          {current?.reason && (
            <div className={styles.reason}>{current.reason}</div>
          )}
          {workId && <Link href={'/work/' + workId}>Open Work · {workId}</Link>}
          {workId && current?.mergeCommit && (
            <Link
              href={'/work/' + workId + '#acceptance-' + current.mergeCommit}
            >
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
        </div>
      </div>
    </section>
  );
}
