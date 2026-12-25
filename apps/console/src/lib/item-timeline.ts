import {
  compareRunOrder,
  type FreshSessionReason,
  type Run,
  type RunEvent,
  type Task,
} from '@agent-lcars/orchestrator';
import { isSafeIdentifier } from '@agent-lcars/telemetry';
import type { ItemTimelineEvent } from '@agent-lcars/work';
import type { ItemView } from '@agent-lcars/work/derive';

const REQUEST_LABELS: Record<NonNullable<Run['requestSource']>, string> = {
  caller: 'Run requested',
  'auto-retry': 'Automatic retry requested',
  'provider-fallback': 'Provider fallback requested',
  'delivery-correction': 'Delivery correction requested',
  event: 'Resumed by event',
};

function transitionLabel(run: Run, event: RunEvent): string {
  if (event.by === 'request') {
    // Automatic successors can inherit the triggering reply's parameters.
    if (run.requestSource && run.requestSource !== 'caller')
      return REQUEST_LABELS[run.requestSource];
    if (event.intervention?.kind === 'work-api-redispatch')
      return 'Redispatched';
    if (
      event.intervention?.kind === 'work-api-reply' ||
      run.params?.['mode'] === 'reply'
    )
      return 'Reply received';
    return REQUEST_LABELS.caller;
  }
  if (event.by === 'dispatch') return 'Dispatched';
  if (event.to === 'canceled') return 'Run canceled';
  if (event.to === 'lost') return 'Run lost';
  if (event.to === 'finished' && run.result) {
    if (run.result.dependencyWorkId) return 'Waiting for dependent work';
    if (run.result.summary === 'superseded') return 'Run superseded';
    if (run.result.summary === 'park') return 'Waiting for a reply';
    return run.result.ok ? 'Run succeeded' : 'Run failed';
  }
  if (event.by === 'executor') return 'Worker update';
  return `Run ${event.to}`;
}

/** The archive receipt proves local restoration. Only activity on this
 * exact run and session after startup proves the provider continued it.
 * A restored transcript can carry timestamps from long before this run. */
export function resumedSessionAt(
  run: Run,
  sessions: ItemView['sessions'],
): string | undefined {
  const restore = run.queue?.sessionRestore;
  const started = run.queue?.providerProcessStartedAt;
  if (restore?.status !== 'restored' || !started) return undefined;
  if (restore.resumedAt) return restore.resumedAt;
  const after = Math.max(Date.parse(restore.observedAt), Date.parse(started));
  const activity = sessions.find(
    (session) =>
      session.runId === run.runId &&
      session.sessionId === run.params?.['resumeSessionId'] &&
      Date.parse(session.lastActivityAt) > after,
  );
  return activity ? new Date(activity.lastActivityAt).toISOString() : undefined;
}

const FRESH_DETAILS = {
  'provider-changed':
    'The provider changed. Sessions cannot move between providers.',
  'access-changed': 'Cross-repository access changed since the previous run.',
  'history-changed':
    'Another run was admitted while LCARS was checking the previous session.',
  'incompatible-history': 'No earlier coding run was eligible to continue.',
  'unsupported-provider': 'This provider does not support session reuse.',
  'no-session': 'No matching top-level session was recorded for this provider.',
  'missing-archive': 'The previous session had no usable archive.',
  'telemetry-unavailable': 'LCARS could not read session history.',
} satisfies Record<Exclude<FreshSessionReason, 'explicit-fresh'>, string>;

function sessionEvents(
  run: Run,
  sessions: ItemView['sessions'],
  followUp: boolean,
): ItemTimelineEvent[] {
  const { params, queue, runId } = run;
  const id = params?.['resumeSessionId'];
  const uri = params?.['resumeTranscriptGcsUri'];
  const started = queue?.providerProcessStartedAt;
  if (id || uri) {
    if (!id || !uri) return [];
    const link = isSafeIdentifier(id) ? { sessionId: id } : {};
    const events: ItemTimelineEvent[] = [
      { at: run.createdAt, runId, label: 'Session resume requested', ...link },
    ];
    const restore = queue?.sessionRestore;
    if (!restore) return events;
    events.push({
      at: restore.observedAt,
      runId,
      label:
        restore.status === 'failed'
          ? 'Session restore failed'
          : 'Session archive restored',
      ...link,
    });
    const resumedAt = resumedSessionAt(run, sessions);
    if (resumedAt)
      events.push({
        at: resumedAt,
        runId,
        label: 'Resumed the previous session',
        ...link,
      });
    return events;
  }
  if (!started || params?.['runbook']) return [];
  const mode = params?.['mode'];
  const reason = run.sessionDecision?.reason;
  const explicit =
    params?.['replyResumeRequested'] === 'false' || reason === 'explicit-fresh';
  const detail =
    run.requestSource === 'provider-fallback'
      ? 'LCARS switched to a fallback provider.'
      : reason &&
          reason !== 'resume' &&
          reason !== 'selected' &&
          reason !== 'explicit-fresh'
        ? FRESH_DETAILS[reason]
        : 'No compatible session was selected.';
  if (
    !explicit &&
    mode !== 'reply' &&
    mode !== 'event' &&
    !(followUp && mode === 'implement')
  )
    return [];
  return [
    {
      at: started,
      runId,
      label: explicit ? 'Started fresh by request' : 'Started fresh',
      ...(!explicit && { detail }),
    },
  ];
}

/** One read, one ordering for both anchors. Project only selected observations.
 * A run's updatedAt may be a lease renewal or a later delivery observation. */
export function itemTimeline(
  runs: readonly Run[],
  item?: Pick<ItemView, 'sessions' | 'closedAt' | 'providerRouting'>,
  task?: Pick<
    Task,
    'sourceObservedAt' | 'desiredRevision' | 'eventResumes' | 'waitingReplies'
  >,
): ItemTimelineEvent[] {
  const events: ItemTimelineEvent[] = [];
  // A retry keeps its predecessor's source clocks. A claimed run can also
  // outlive a change to the desired revision, before any successor exists.
  const seen = new Set<string>();
  function observe(clocks: Task['sourceObservedAt'], runId?: string) {
    for (const [detail, at] of Object.entries(clocks ?? {})) {
      const key = `${at}:${detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({
        at,
        label: 'Source observed',
        detail,
        ...(runId && { runId }),
      });
    }
  }

  const sessions = new Map<string, ItemView['sessions']>();
  for (const session of item?.sessions ?? []) {
    const group = sessions.get(session.runId);
    if (group) group.push(session);
    else sessions.set(session.runId, [session]);
  }
  for (const [index, run] of [...runs].sort(compareRunOrder).entries()) {
    const { runId, queue, delivery, triagePublication } = run;
    function add(at: string | undefined, label: string, detail?: string) {
      if (at === undefined) return;
      events.push({ at, label, runId, ...(detail && { detail }) });
    }

    observe(run.sourceRevision?.observedAt, runId);
    // Older runs can lack the admission event. Never fabricate a result time.
    if (!run.events.some((event) => event.by === 'request'))
      add(run.createdAt, 'Run admitted', run.pipeline);
    for (const event of run.events) {
      const details = [
        run.pipeline,
        `${event.by} → ${event.to}`,
        event.intervention?.principal,
        event.intervention &&
        event.note === `canceled by ${event.intervention.principal}`
          ? undefined
          : event.note,
        event.to === 'finished' ? run.result?.summary : undefined,
      ];
      add(
        event.at,
        transitionLabel(run, event),
        details.filter(Boolean).join(' · '),
      );
    }
    add(queue?.claimedAt, 'Runner claimed work', queue?.claimedBy);
    if (queue?.startupPlacement)
      add(
        queue.startupPlacement.observedAt,
        'Placement observed',
        queue.startupPlacement.state,
      );
    add(queue?.firstHeartbeatAt, 'First worker heartbeat');
    add(
      queue?.providerProcessStartedAt,
      'Provider process started',
      run.pipeline,
    );
    events.push(...sessionEvents(run, sessions.get(runId) ?? [], index > 0));
    for (const steer of run.acceptedSteers ?? [])
      add(
        steer.acceptedAt,
        steer.kind === 'reply'
          ? 'Agent took a reply while working'
          : 'Agent took an event while working',
      );
    add(run.reviewSuperseded?.observedAt, 'Review superseded');
    add(triagePublication?.sourceComment?.updatedAt, 'Triage comment updated');
    add(triagePublication?.dispatchRequested, 'Triage dispatch requested');
    if (delivery)
      add(
        delivery.observedAt,
        `Delivery ${delivery.state}`,
        `${delivery.repo}#${delivery.number}`,
      );

    for (const session of sessions.get(runId) ?? []) {
      // Telemetry is optional, and unlike the run clocks these are free strings.
      const start = Date.parse(session.startedAt);
      const last = Date.parse(session.lastActivityAt);
      if (Number.isFinite(start))
        add(
          new Date(start).toISOString(),
          'Session started',
          session.sessionId,
        );
      if (Number.isFinite(last) && last !== start)
        add(
          new Date(last).toISOString(),
          'Last session activity',
          session.sessionId,
        );
    }
  }
  observe(task?.desiredRevision?.observedAt);
  observe(task?.sourceObservedAt);

  const routing = item?.providerRouting;
  if (routing) {
    const accepted = routing.acceptedGeneration;
    if (accepted && routing.status === 'refused') {
      events.push({
        at: accepted.requestedAt,
        label: 'Provider change accepted',
        detail: accepted.pipeline,
        runId: accepted.runId,
      });
    }
    const runId =
      routing.status === 'accepted' ? accepted?.runId : routing.fromRunId;
    events.push({
      at: routing.requestedAt,
      label: `Provider change ${routing.status}`,
      detail: [routing.requestedPipeline, routing.actor, routing.reason]
        .filter(Boolean)
        .join(' · '),
      ...(runId && { runId }),
    });
  }
  for (const event of task?.eventResumes?.pending ?? [])
    events.push({ at: event.receivedAt, label: 'Resume event received' });
  for (const reply of task?.waitingReplies ?? [])
    events.push({ at: reply.receivedAt, label: 'Reply waiting for the agent' });
  if (item?.closedAt)
    events.push({ at: item.closedAt, label: 'Work item closed' });

  // Stable sort preserves generation and append order even for simultaneous
  // transitions (e.g. a lost run and its automatic retry).
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
