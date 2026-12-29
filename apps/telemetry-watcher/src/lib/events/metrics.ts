import * as http from 'node:http';

import { HARNESS_CHANNEL } from '@agent-lcars/telemetry';
import {
  SESSION_ATTENTION_STATES,
  SESSION_MESSAGE_OUTCOMES,
  type SessionAttention,
} from '@agent-lcars/work';
import { Counter, Gauge, Histogram, Registry } from 'prom-client';

import type { PaneChange } from '../hook/pane-event';
import { ArchiveMetrics } from './archive-metrics';
import type { SessionReportKind } from './subscribe-forwarder';
import {
  UNDELIVERABLE_REASONS,
  type UndeliverableReason,
} from './terminal-target';

/**
 * Prometheus metrics for the delivery agent, served on loopback.
 *
 * Idle is distinct from failure: `configured` says whether this host has a
 * subscription credential at all, `stream_open` whether the streaming pull
 * is up, and `in_flight` whether any delivery is waiting. A configured agent
 * with an open stream, nothing in flight and no deliveries is idle, not
 * broken; a configured agent whose last successful pull is old is broken.
 */
export const DELIVERY_OUTCOMES = [
  'delivered',
  'undeliverable',
  'retried',
  'invalid',
  'duplicate',
  'superseded',
  'dropped',
] as const;
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];

/** How a delivered notice reached its session. */
export const DELIVERY_CHANNELS = [
  /** The harness's own input API, in an attached session. */
  'native',
  /** Context a tool or model hook returned during a running turn. */
  'hook',
  /** Added to the running turn through Codex's app-server daemon. */
  'codex-steer',
  'codex-queue',
  /** Typed into the session's herdr-core terminal. */
  'terminal',
] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

/** Session reports: reported; retried (will try again); rejected (LCARS
 * refused it, so it is not retried); failed (given up after retries). */
export const SESSION_REPORT_OUTCOMES = [
  'reported',
  'retried',
  'rejected',
  'failed',
] as const;
export type SessionReportOutcome = (typeof SESSION_REPORT_OUTCOMES)[number];

export const SESSION_ATTENTION_OUTCOMES = [
  'reported',
  /** Will be tried again. */
  'retried',
  /** LCARS refused the wait; not sent again until the session waits on
   * something else. */
  'rejected',
] as const;
export type SessionAttentionOutcome =
  (typeof SESSION_ATTENTION_OUTCOMES)[number];

/** What became of an operator message; `invalid` is one this host could
 * not read or that was not addressed to it. */
export const OPERATOR_MESSAGE_OUTCOMES = [
  ...SESSION_MESSAGE_OUTCOMES,
  'invalid',
] as const;
export type OperatorMessageOutcome = (typeof OPERATOR_MESSAGE_OUTCOMES)[number];

export const OPERATOR_REPORT_OUTCOMES = [
  'reported',
  /** Will be sent again. */
  'retried',
  /** The Console refused it, or never took it in a day; not sent again. */
  'rejected',
] as const;
export type OperatorReportOutcome = (typeof OPERATOR_REPORT_OUTCOMES)[number];

/** Seconds from the router publishing a delivery to its turn starting. */
const LATENCY_BUCKETS = [1, 5, 15, 30, 60, 300, 900, 3_600, 21_600] as const;

export const TRANSCRIPT_SHARING_STATES = ['off', 'running', 'failed'] as const;
export type TranscriptSharingState = (typeof TRANSCRIPT_SHARING_STATES)[number];
export const SNAPSHOT_OUTCOMES = ['archived', 'failed'] as const;

const TERMINAL_CHANGES = [
  'blocked',
  'answered',
  'stopped',
  'failed',
  'gone',
] as const satisfies readonly PaneChange['kind'][];

const PREFIX = 'lcars_events_agent';

export class DeliveryMetrics {
  outlineConfigured = 0;
  outlineInFlight = 0;
  outlineOldestPending = 0;
  outlineSourcesFailed = 0;
  outlineJobs = 0;
  outlineErrors = 0;
  outlineLastSuccess = 0;
  githubRestoreReady = 0;
  githubSourcesFailed = 0;
  githubStreamsWanted = 0;
  githubStreamsOpen = 0;
  githubOldestSnapshot = 0;
  githubSnapshots = 0;
  githubErrors = 0;
  githubReconnects = 0;
  configured = 0;
  streamOpen = 0;
  inFlight = 0;
  /** Unix seconds; 0 until the first successful pull. */
  lastSuccessfulPull = 0;
  streamErrors = 0;
  noticesSocketUp = 0;
  attachedSessions: () => ReadonlyMap<string, number> = () => new Map();
  readonly deliveries = new Map<DeliveryOutcome, number>(
    DELIVERY_OUTCOMES.map((outcome) => [outcome, 0]),
  );
  readonly undeliverable = new Map<UndeliverableReason, number>(
    UNDELIVERABLE_REASONS.map((reason) => [reason, 0]),
  );
  /** Session idle and ended reports to LCARS, by kind and outcome. */
  readonly sessionReports = new Map<string, number>(
    (['idle', 'ended'] as const).flatMap((kind) =>
      SESSION_REPORT_OUTCOMES.map((outcome) => [`${kind}\u0000${outcome}`, 0]),
    ),
  );

  /** The operator's standing transcript consent and its sharer process. */
  transcriptSharing: TranscriptSharingState = 'off';
  transcriptSharingSessions = { following: 0, retrying: 0 };

  /** The session archiver process. */
  readonly archive: ArchiveMetrics;

  /** Waits LCARS holds for this host's sessions, as last reported. */
  sessionAttentionWaiting = { blocked: 0 };

  /** Whether this host's operator turned operator messages on. */
  operatorMessagesAccepted: () => boolean = () => false;

  private readonly registry = new Registry();
  private readonly deliveriesCounter: Counter<'outcome' | 'channel'>;
  private readonly undeliverableCounter: Counter<'reason'>;
  private readonly localRequestsCounter: Counter<'op' | 'outcome'>;
  private readonly sessionReportsCounter: Counter<'kind' | 'outcome'>;
  private readonly sessionAttentionCounter: Counter<'attention' | 'outcome'>;
  private readonly operatorMessagesCounter: Counter<'outcome'>;
  private readonly operatorReportsCounter: Counter<'outcome'>;
  private readonly terminalObservationsCounter: Counter<'kind'>;
  private readonly latencyHistogram: Histogram;
  private readonly snapshotsCounter: Counter<'outcome'>;

  constructor() {
    const registers = [this.registry];
    const registerGauge = (name: string, help: string, read: () => number) => {
      new Gauge({
        name: `${PREFIX}_${name}`,
        help,
        registers,
        collect() {
          this.set(read());
        },
      });
    };
    const registerCounter = (
      name: string,
      help: string,
      read: () => number,
    ) => {
      new Counter({
        name: `${PREFIX}_${name}`,
        help,
        registers,
        collect() {
          this.reset();
          this.inc(read());
        },
      });
    };

    registerGauge(
      'outline_configured',
      'Trusted Outline API source configured on this host; zero is disabled.',
      () => this.outlineConfigured,
    );
    registerGauge(
      'outline_in_flight',
      'Pike inbox jobs including queue, debounce, API and report waits; zero is idle.',
      () => this.outlineInFlight,
    );
    registerGauge(
      'outline_oldest_pending_timestamp_seconds',
      'Oldest pending Outline publication; zero when the inbox is empty.',
      () => this.outlineOldestPending,
    );
    registerGauge(
      'outline_sources_failed',
      'Outline source failures awaiting recovery or retry.',
      () => this.outlineSourcesFailed,
    );
    registerGauge(
      'outline_last_success_timestamp_seconds',
      'Last successful Outline source job; age alone does not indicate failure.',
      () => this.outlineLastSuccess,
    );
    registerCounter(
      'outline_jobs_total',
      'Completed Outline source jobs.',
      () => this.outlineJobs,
    );
    registerCounter(
      'outline_errors_total',
      'Outline source job failures.',
      () => this.outlineErrors,
    );
    registerGauge(
      'github_sources_failed',
      'Wanted PR sources whose latest attach/read/publish failed; idle is zero.',
      () => this.githubSourcesFailed,
    );
    registerGauge(
      'github_restore_ready',
      'One after the console registration inventory has been restored; zero is unknown or failed.',
      () => this.githubRestoreReady,
    );
    registerGauge(
      'github_streams_wanted',
      'Non-App PR streams requested on this host; zero is idle.',
      () => this.githubStreamsWanted,
    );
    registerGauge(
      'github_streams_open',
      'Non-App PR listener processes that have attached.',
      () => this.githubStreamsOpen,
    );
    registerGauge(
      'github_oldest_snapshot_timestamp_seconds',
      'Oldest successful state read among wanted PR streams; zero means unknown or idle.',
      () => this.githubOldestSnapshot,
    );
    registerCounter(
      'github_snapshots_total',
      'Successful authoritative PR state reads after stream attach or events.',
      () => this.githubSnapshots,
    );
    registerCounter(
      'github_errors_total',
      'GitHub stream attach, state read or publication failures.',
      () => this.githubErrors,
    );
    registerCounter(
      'github_reconnects_total',
      'Routine GitHub stream closes that gh reattached; each is followed by a resnapshot.',
      () => this.githubReconnects,
    );
    registerGauge(
      'configured',
      'One when this host has a subscription credential; zero means the agent is deliberately idle.',
      () => this.configured,
    );
    registerGauge(
      'stream_open',
      'One while the streaming pull of this host subscription is open.',
      () => this.streamOpen,
    );
    registerGauge(
      'in_flight',
      'Deliveries held now, waiting for or typing into their session.',
      () => this.inFlight,
    );
    registerGauge(
      'last_successful_pull_timestamp_seconds',
      'Unix time the streaming pull was last known healthy: a message arrived or the stream stayed open without error.',
      () => this.lastSuccessfulPull,
    );
    registerCounter(
      'stream_errors_total',
      'Streaming pull failures that closed the stream.',
      () => this.streamErrors,
    );

    this.deliveriesCounter = new Counter({
      name: `${PREFIX}_deliveries_total`,
      help: 'Deliveries by outcome, and by channel once delivered; retried is a delivery released back to Pub/Sub while its session stayed busy.',
      labelNames: ['outcome', 'channel'] as const,
      registers,
    });
    for (const outcome of DELIVERY_OUTCOMES) {
      for (const channel of outcome === 'delivered'
        ? DELIVERY_CHANNELS
        : ['none'])
        this.deliveriesCounter.inc({ outcome, channel }, 0);
    }

    const attachedSessions = () => this.attachedSessions();
    new Gauge({
      name: `${PREFIX}_attached_sessions`,
      help: 'Sessions attached for native delivery now; zero is idle when none runs.',
      labelNames: ['runtime'] as const,
      registers,
      collect() {
        this.reset();
        const counts = attachedSessions();
        for (const [runtime, { interactive }] of Object.entries(
          HARNESS_CHANNEL,
        ))
          if (interactive.transport === 'in-process')
            this.set({ runtime }, counts.get(runtime) ?? 0);
      },
    });

    const noticesSocketUp = () => this.noticesSocketUp;
    new Gauge({
      name: `${PREFIX}_notices_socket_up`,
      help: '1 while sessions can attach for native delivery; 0 on a configured host sends every notice another way.',
      registers,
      collect() {
        this.set(noticesSocketUp());
      },
    });

    this.undeliverableCounter = new Counter({
      name: `${PREFIX}_undeliverable_total`,
      help: 'Undeliverable deliveries by reason.',
      labelNames: ['reason'] as const,
      registers,
    });
    for (const reason of UNDELIVERABLE_REASONS) {
      this.undeliverableCounter.inc({ reason }, 0);
    }

    this.localRequestsCounter = new Counter({
      name: `${PREFIX}_local_requests_total`,
      help: 'Subscribe, list and unsubscribe requests from sessions on this host, by outcome (ok or the error returned).',
      labelNames: ['op', 'outcome'] as const,
      registers,
    });

    this.sessionReportsCounter = new Counter({
      name: `${PREFIX}_session_reports_total`,
      help: "Reports of this host's sessions going idle or ending, by outcome: reported; retried (will try again); rejected (LCARS refused it); failed (gave up).",
      labelNames: ['kind', 'outcome'] as const,
      registers,
    });
    for (const kind of ['idle', 'ended'] as const) {
      for (const outcome of SESSION_REPORT_OUTCOMES) {
        this.sessionReportsCounter.inc({ kind, outcome }, 0);
      }
    }

    this.archive = new ArchiveMetrics(this.registry, PREFIX);
    const sharingState = () => this.transcriptSharing;
    const sharingSessions = () => this.transcriptSharingSessions;
    new Gauge({
      name: `${PREFIX}_transcript_sharing`,
      help: 'Standing transcript sharing, 1 for the current state: off (no consent); running; failed (the sharer exited and waits to be restarted).',
      labelNames: ['state'] as const,
      registers,
      collect() {
        for (const state of TRANSCRIPT_SHARING_STATES)
          this.set({ state }, sharingState() === state ? 1 : 0);
      },
    });
    new Gauge({
      name: `${PREFIX}_transcript_sharing_sessions`,
      help: 'Sessions the transcript sharer is following, and sessions it is retrying after a failure. Excluded sessions are in neither.',
      labelNames: ['state'] as const,
      registers,
      collect() {
        this.set({ state: 'following' }, sharingSessions().following);
        this.set({ state: 'retrying' }, sharingSessions().retrying);
      },
    });
    this.snapshotsCounter = new Counter({
      name: `${PREFIX}_transcript_sharing_snapshots_total`,
      help: 'Snapshots the transcript sharer took when a followed session ended, by outcome.',
      labelNames: ['outcome'] as const,
      registers,
    });
    for (const outcome of SNAPSHOT_OUTCOMES)
      this.snapshotsCounter.inc({ outcome }, 0);

    this.sessionAttentionCounter = new Counter({
      name: `${PREFIX}_session_attention_reports_total`,
      help: "Reports of whether this host's sessions wait on their operator, by attention (blocked, none) and outcome: reported; retried (will try again); rejected (LCARS refused it).",
      labelNames: ['attention', 'outcome'] as const,
      registers,
    });
    for (const attention of SESSION_ATTENTION_STATES) {
      for (const outcome of SESSION_ATTENTION_OUTCOMES) {
        this.sessionAttentionCounter.inc({ attention, outcome }, 0);
      }
    }
    const waiting = () => this.sessionAttentionWaiting;
    new Gauge({
      name: `${PREFIX}_session_attention_waiting`,
      help: "This host's sessions LCARS lists as waiting on their operator, by attention: blocked (an approval or question dialog). Zero is nobody waiting.",
      labelNames: ['attention'] as const,
      registers,
      collect() {
        this.set({ attention: 'blocked' }, waiting().blocked);
      },
    });

    this.operatorMessagesCounter = new Counter({
      name: `${PREFIX}_operator_messages_total`,
      help: "Messages an admin sent from the Console to this host's sessions, by outcome: delivered (typed, turn started); unconfirmed (typed, no turn seen); busy, expired, undeliverable, refused (not typed; refused is this host having them turned off); failed; invalid.",
      labelNames: ['outcome'] as const,
      registers,
    });
    for (const outcome of OPERATOR_MESSAGE_OUTCOMES)
      this.operatorMessagesCounter.inc({ outcome }, 0);
    this.operatorReportsCounter = new Counter({
      name: `${PREFIX}_operator_message_reports_total`,
      help: 'Reports to LCARS of what became of an operator message, by outcome: reported; retried (will try again); rejected (LCARS refused it, or never took it in a day).',
      labelNames: ['outcome'] as const,
      registers,
    });
    for (const outcome of OPERATOR_REPORT_OUTCOMES)
      this.operatorReportsCounter.inc({ outcome }, 0);
    const accepted = () => this.operatorMessagesAccepted();
    new Gauge({
      name: `${PREFIX}_operator_messages_accepted`,
      help: "1 while this host's operator has turned messages from the Console on (lcars session messages on); 0 is off, the default, and not a failure.",
      registers,
      collect() {
        this.set(accepted() ? 1 : 0);
      },
    });

    this.terminalObservationsCounter = new Counter({
      name: `${PREFIX}_terminal_observations_total`,
      help: 'Session events recorded from a terminal status rather than a hook, by what the status showed.',
      labelNames: ['kind'] as const,
      registers,
    });
    for (const kind of TERMINAL_CHANGES) {
      this.terminalObservationsCounter.inc({ kind }, 0);
    }

    this.latencyHistogram = new Histogram({
      name: `${PREFIX}_delivery_latency_seconds`,
      help: 'Seconds from publication to a started turn.',
      buckets: [...LATENCY_BUCKETS],
      registers,
    });
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  count(outcome: DeliveryOutcome, channel?: DeliveryChannel): void {
    this.deliveries.set(outcome, (this.deliveries.get(outcome) ?? 0) + 1);
    this.deliveriesCounter.inc({ outcome, channel: channel ?? 'none' });
  }

  countUndeliverable(reason: UndeliverableReason): void {
    this.undeliverable.set(reason, (this.undeliverable.get(reason) ?? 0) + 1);
    this.undeliverableCounter.inc({ reason });
  }

  countLocalRequest(op: string, outcome: string): void {
    this.localRequestsCounter.inc({ op, outcome });
  }

  countSessionReport(
    kind: SessionReportKind,
    outcome: SessionReportOutcome,
  ): void {
    const key = `${kind}\u0000${outcome}`;
    this.sessionReports.set(key, (this.sessionReports.get(key) ?? 0) + 1);
    this.sessionReportsCounter.inc({ kind, outcome });
  }

  countTranscriptSnapshot(outcome: (typeof SNAPSHOT_OUTCOMES)[number]): void {
    this.snapshotsCounter.inc({ outcome });
  }

  countTerminalObservation(kind: PaneChange['kind']): void {
    this.terminalObservationsCounter.inc({ kind });
  }

  countSessionAttention(
    attention: SessionAttention,
    outcome: SessionAttentionOutcome,
  ): void {
    this.sessionAttentionCounter.inc({ attention, outcome });
  }

  countOperatorMessage(outcome: OperatorMessageOutcome): void {
    this.operatorMessagesCounter.inc({ outcome });
  }

  countOperatorMessageReport(outcome: OperatorReportOutcome): void {
    this.operatorReportsCounter.inc({ outcome });
  }

  observeLatency(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.latencyHistogram.observe(seconds);
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}

/** Serves `/metrics` and `/healthz` on a loopback address only. `/healthz`
 * fails only when the agent is configured and its stream is down. */
export function serveMetrics(
  metrics: DeliveryMetrics,
  port: number,
  host = '127.0.0.1',
): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405).end();
      return;
    }
    if (request.url === '/metrics') {
      void metrics
        .render()
        .then((body) => {
          response
            .writeHead(200, {
              'content-type': metrics.contentType,
            })
            .end(body);
        })
        .catch(() => {
          response.writeHead(500).end();
        });
      return;
    }
    if (request.url === '/healthz') {
      const healthy = metrics.configured === 0 || metrics.streamOpen === 1;
      response
        .writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            configured: metrics.configured === 1,
            streamOpen: metrics.streamOpen === 1,
            inFlight: metrics.inFlight,
          }),
        );
      return;
    }
    response.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
