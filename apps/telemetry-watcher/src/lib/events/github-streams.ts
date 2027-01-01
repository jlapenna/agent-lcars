import {
  type AgentEventSubscriptionView,
  commentPredatesSubscription,
  eventEndsSubscription,
  MAX_AGENT_EVENT_CLOCK_SKEW_MS,
  parseAgentEventKey,
  subscriptionMatches,
} from '@agent-lcars/work';

import type { DeliveryLog } from './delivery-agent';
import {
  GITHUB_SOURCE_FAILURES,
  GithubSourceError,
  type GithubSourceFailure,
  githubSourceFailure,
} from './github-stream-failure';
import {
  type OpenPreviewListener,
  type PreviewListener,
} from './github-stream-process';
import {
  type GithubPreviewRead,
  readGithubPreviewEvents,
  validGithubPreviewNotice,
} from './github-stream-source';
import type { GithubStreamCheckpoints } from './github-stream-state';
import type { DeliveryMetrics } from './metrics';
import type { SubscriptionForwarder } from './subscribe-forwarder';

type Subscription = AgentEventSubscriptionView;
interface Stream {
  readonly key: string;
  readonly repository: string;
  readonly number: number;
  readonly subscriptions: Map<string, Subscription>;
  since: string;
  listener?: PreviewListener;
  starting?: Promise<void>;
  reading?: Promise<void>;
  dirty: boolean;
  stopped: boolean;
  attached: boolean;
  detachedAt?: number;
  retry?: ReturnType<typeof setTimeout>;
  failures: number;
  lastSnapshot: number;
  failed: boolean;
  checkpointLoaded: boolean;
}
export interface GithubStreamsDeps {
  readonly forwarder: SubscriptionForwarder;
  readonly api: GithubPreviewRead;
  readonly checkpoints?: GithubStreamCheckpoints;
  readonly open: OpenPreviewListener;
  readonly metrics: DeliveryMetrics;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

/** `lcars watch` gives up after 120 seconds. The agent must refuse and remove
 * the registration before that, or a late confirmation would leave a watch its
 * user saw fail. What is left covers the Console calls around the attachment,
 * 15 seconds each: up to three before it and one for the removal. */
const CONFIRM_WITHIN_MS = 90_000;
const BEGIN_WITHIN_MS = 45_000;

async function within(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new GithubSourceError('timed-out')),
      Math.max(0, ms),
    );
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How soon to report a comment again while its writer may still confirm it. */
const RECEIPT_RECHECK_MS = 3_000;

/** Owns only host PR sources; existing Pub/Sub delivery still owns notices.
 * One live stream per key, shared by this host's sessions. No polling; reads
 * happen at attachment, on notifications, or after a failed read/connection.
 * Shutdown/restart restores registrations from the console. */
export class GithubStreams {
  private readonly streams = new Map<string, Stream>();
  private readonly cleanupTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly sessionOperations = new Map<string, Promise<unknown>>();
  private stopped = false;
  private restoreRetry?: ReturnType<typeof setTimeout>;
  readonly forwarder: SubscriptionForwarder;
  constructor(private readonly deps: GithubStreamsDeps) {
    const base = deps.forwarder;
    this.forwarder = {
      ...base,
      subscribe: (sessionId, request) => {
        const asked = Date.now();
        return this.forSession(sessionId, async () => {
          // It waited behind the session's other requests; nothing is registered.
          if (Date.now() - asked > BEGIN_WITHIN_MS)
            return this.refuse('timed-out');
          const ordinary = await base.subscribe(sessionId, request);
          if (ordinary.ok && !ordinary.value.githubStream) return ordinary;
          if (
            !ordinary.ok &&
            !(
              ordinary.error === 'forbidden' &&
              ordinary.message.includes('App source does not watch')
            )
          )
            return ordinary;
          // Keep old registrations on attach failure, but remove a newly created
          // one so the failed CLI operation cannot leave a false-success wait.
          const before = await base.list(sessionId);
          if (!before.ok) return before;
          const subscribed = ordinary.ok
            ? ordinary
            : await base.subscribe(sessionId, request, true);
          if (!subscribed.ok) return subscribed;
          if (!subscribed.value.githubStream) return subscribed;
          // A deliberate attachment supersedes an older end report even
          // when the Console returns the same registration and timestamp.
          const registration = { ...subscribed.value };
          const previous = this.streams
            .get(registration.key)
            ?.subscriptions.get(registration.id);
          try {
            await within(
              this.add(registration),
              asked + CONFIRM_WITHIN_MS - Date.now(),
            );
            this.cancelCleanup(subscribed.value.id);
            return subscribed;
          } catch (error) {
            const reason = githubSourceFailure(error);
            const stream = this.streams.get(registration.key);
            if (
              previous?.createdAt === registration.createdAt &&
              stream?.subscriptions.get(registration.id) === registration
            )
              stream.subscriptions.set(registration.id, previous);
            if (!before.value.some((s) => s.id === subscribed.value.id)) {
              await this.cleanup(registration);
              if (stream?.subscriptions.has(subscribed.value.id))
                this.retry(stream, error);
            }
            return this.refuse(reason);
          }
        });
      },
      unsubscribe: async (id, expectedCreatedAt) => {
        const previous = [...this.streams.values()]
          .map((stream) => stream.subscriptions.get(id))
          .find(Boolean);
        const result = await base.unsubscribe(id, expectedCreatedAt);
        if (result.ok)
          this.remove(id, result.value.createdAt ?? previous?.createdAt);
        else if (result.error === 'not-found')
          this.remove(id, previous?.createdAt);
        return result;
      },
      reportSession: async (sessionId, kind, occurredAt) => {
        // Snapshot before the first await. A resumed session can replace a
        // watch while its earlier end notice is in flight.
        const closing =
          kind === 'ended'
            ? [...this.streams.values()].flatMap((stream) =>
                [...stream.subscriptions.values()].filter(
                  (s) =>
                    s.target.type === 'session' &&
                    s.target.sessionId === sessionId,
                ),
              )
            : [];
        const result = await base.reportSession(sessionId, kind, occurredAt);
        if (!result.ok) return result;
        for (const subscription of closing)
          await this.forSession(sessionId, () => this.cleanup(subscription));
        return result;
      },
    };
  }

  private refuse(reason: GithubSourceFailure) {
    this.deps.log({
      level: 'warn',
      msg: 'GitHub watch refused',
      component: 'github-stream',
      reason,
    });
    return {
      ok: false,
      error: 'unavailable',
      message: `watch not confirmed (${reason}): ${GITHUB_SOURCE_FAILURES[reason]}`,
      retryable: true,
    } as const;
  }

  // A repeated watch can reuse the very same registration. Wait for an
  // in-flight DELETE before subscribing and let a successful attach cancel
  // any pending retry before it can run.
  private forSession<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.sessionOperations.get(sessionId);
    const current = previous ? previous.then(action, action) : action();
    this.sessionOperations.set(sessionId, current);
    return current.finally(() => {
      if (this.sessionOperations.get(sessionId) === current)
        this.sessionOperations.delete(sessionId);
    });
  }

  private cancelCleanup(id: string): void {
    clearTimeout(this.cleanupTimers.get(id));
    this.cleanupTimers.delete(id);
  }

  private async cleanup(
    subscription: Subscription,
    attempt = 0,
  ): Promise<void> {
    const { id, createdAt, key, target } = subscription;
    const current = () =>
      this.streams.get(key)?.subscriptions.get(id) === subscription;
    if (this.stopped || target.type !== 'session' || !current()) return;
    const result = await this.deps.forwarder.unsubscribe(id, createdAt);
    if (
      result.ok ||
      result.error === 'not-found' ||
      result.error === 'conflict'
    ) {
      this.remove(id, createdAt);
      return;
    }
    if (this.stopped || !current()) return;
    // During a rolling upgrade an old Console rejects expectedCreatedAt.
    // Preserve the guard and retry only this deletion, never the end report.
    const retry = result.retryable || result.error === 'invalid-request';
    this.deps.metrics.githubErrors++;
    this.deps.log({
      level: 'error',
      msg: retry
        ? 'GitHub preview cleanup failed; retry scheduled'
        : 'GitHub preview cleanup failed',
      component: 'github-stream',
      stage: 'cleanup',
      error: result.error,
    });
    if (!retry || this.cleanupTimers.has(id)) return;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
    const timer = setTimeout(() => {
      void this.forSession(target.sessionId, async () => {
        if (this.cleanupTimers.get(id) !== timer) return;
        this.cleanupTimers.delete(id);
        await this.cleanup(subscription, attempt + 1);
      });
    }, delay);
    this.cleanupTimers.set(id, timer);
  }

  async restore(): Promise<void> {
    const listed = await this.deps.forwarder.list(undefined);
    if (this.stopped) return;
    if (!listed.ok) {
      this.deps.metrics.githubRestoreReady = 0;
      this.deps.metrics.githubErrors++;
      this.restoreRetry = setTimeout(() => {
        this.restoreRetry = undefined;
        void this.restore();
      }, 60_000);
      this.deps.log({
        level: 'error',
        msg: 'GitHub registration restore failed; retry scheduled',
        component: 'github-stream',
        stage: 'restore',
      });
      return;
    }
    this.deps.metrics.githubRestoreReady = 1;
    await Promise.all(
      listed.value
        .filter((s) => s.githubStream)
        .map(async (subscription) => {
          try {
            await this.add(subscription);
          } catch {
            /* add schedules an observable retry. */
          }
        }),
    );
  }

  private updateMetrics(): void {
    this.deps.metrics.githubStreamsWanted = this.streams.size;
    this.deps.metrics.githubSourcesFailed = [...this.streams.values()].filter(
      (s) => s.failed,
    ).length;
    this.deps.metrics.githubStreamsOpen = [...this.streams.values()].filter(
      (s) => s.attached,
    ).length;
    const snapshots = [...this.streams.values()].map((s) => s.lastSnapshot);
    this.deps.metrics.githubOldestSnapshot = snapshots.length
      ? Math.min(...snapshots) / 1000
      : 0;
  }

  private async add(subscription: Subscription): Promise<void> {
    if (this.stopped) throw new Error('GitHub streams stopped');
    const parsed = parseAgentEventKey(subscription.key);
    if (!parsed.ok || parsed.value.source !== 'github:pr')
      throw new Error('Not a PR key');
    let stream = this.streams.get(subscription.key);
    if (!stream) {
      const [repository, number] = parsed.value.id.split('#');
      stream = {
        key: subscription.key,
        repository,
        number: Number(number),
        subscriptions: new Map(),
        since: subscription.createdAt,
        dirty: false,
        stopped: false,
        attached: false,
        failures: 0,
        lastSnapshot: 0,
        failed: false,
        checkpointLoaded: false,
      };
      this.streams.set(stream.key, stream);
    }
    if (
      stream.subscriptions.get(subscription.id)?.createdAt !==
      subscription.createdAt
    )
      this.cancelCleanup(subscription.id);
    stream.subscriptions.set(subscription.id, subscription);
    this.updateMetrics();
    if (stream.starting) {
      stream.dirty = true;
      return stream.starting;
    }
    if (!stream.listener) return this.start(stream);
    if (!stream.attached) throw new GithubSourceError('reconnecting');
    // A new subscriber still needs the post-registration read, even when
    // another session already holds the stream.
    try {
      await this.snapshot(stream);
    } catch (error) {
      this.retry(stream, error);
      throw error;
    }
    if (!stream.stopped && !stream.attached)
      throw new GithubSourceError('reconnecting');
  }

  private start(stream: Stream): Promise<void> {
    if (stream.starting) return stream.starting;
    if (stream.retry) {
      clearTimeout(stream.retry);
      stream.retry = undefined;
    }
    stream.starting = (async () => {
      let listener: PreviewListener | undefined;
      try {
        const opened = this.deps.open(
          `https://github.com/${stream.repository}/pull/${stream.number}`,
          () => {
            if (stream.stopped) return;
            if (stream.detachedAt !== undefined) {
              this.deps.log({
                level: 'info',
                msg: 'GitHub preview stream reattached',
                component: 'github-stream',
                key: stream.key,
                gapMs: this.deps.now() - stream.detachedAt,
              });
              stream.detachedAt = undefined;
            }
            stream.attached = true;
            this.updateMetrics();
            stream.dirty = true;
            // On first attach start() performs the read; on reconnect retry it.
            if (stream.listener)
              void this.snapshot(stream).catch((error: unknown) =>
                this.retry(stream, error),
              );
          },
          (input) => {
            if (
              !validGithubPreviewNotice(input, stream.repository, stream.number)
            )
              return;
            stream.dirty = true;
            void this.snapshot(stream).catch((error: unknown) =>
              this.retry(stream, error),
            );
          },
          (reason) => {
            if (stream.stopped) return;
            if (stream.attached) {
              stream.detachedAt = this.deps.now();
              this.deps.log({
                level: reason === 'error' ? 'warn' : 'info',
                msg: 'GitHub preview stream detached',
                component: 'github-stream',
                key: stream.key,
                reason,
              });
            }
            stream.attached = false;
            if (reason === 'reconnect') this.deps.metrics.githubReconnects++;
            else this.deps.metrics.githubErrors++;
            this.updateMetrics();
          },
        );
        listener = opened;
        await opened.ready;
        if (stream.stopped) {
          await opened.stop();
          return;
        }
        stream.listener = opened;
        this.updateMetrics();
        await this.snapshot(stream);
        if (!stream.stopped && !stream.attached)
          throw new GithubSourceError('reconnecting');
        stream.failures = 0;
        void opened.closed.then((reason) => {
          if (stream.listener === opened) stream.listener = undefined;
          stream.attached = false;
          this.updateMetrics();
          if (stream.stopped) return;
          if (reason) this.retry(stream, new GithubSourceError(reason));
          else {
            // The planned renewal. A failed one schedules its own retry.
            this.deps.metrics.githubReconnects++;
            void this.start(stream).catch(() => undefined);
          }
        });
      } catch (error) {
        await listener?.stop();
        stream.listener = undefined;
        stream.attached = false;
        this.updateMetrics();
        this.retry(stream, error);
        throw error;
      }
    })().finally(() => {
      stream.starting = undefined;
    });
    return stream.starting;
  }

  private snapshot(stream: Stream): Promise<void> {
    stream.dirty = true;
    if (stream.reading) return stream.reading;
    stream.reading = (async () => {
      while (stream.dirty && !stream.stopped) {
        stream.dirty = false;
        const now = this.deps.now();
        if (!stream.checkpointLoaded) {
          const saved = this.deps.checkpoints?.get(stream.key);
          if (
            saved &&
            Date.parse(saved) > Date.parse(stream.since) &&
            Date.parse(saved) <= now
          )
            stream.since = saved;
          stream.checkpointLoaded = true;
        }
        const events = await readGithubPreviewEvents(
          this.deps.api,
          stream.repository,
          stream.number,
          stream.since,
          new Date(now).toISOString(),
        );
        if (stream.stopped) return;
        let receiptPending = false;
        for (const event of events) {
          // The response can arrive after a new registration reused the ID.
          const recipients = [...stream.subscriptions.values()];
          const result = await this.deps.forwarder.reportGithub(event);
          if (!result.ok) throw new GithubSourceError('report-failed');
          receiptPending ||= result.value.receiptPending === true;
          for (const s of recipients) {
            if (
              !commentPredatesSubscription(event, s) &&
              subscriptionMatches(s, event) &&
              eventEndsSubscription(s, event)
            )
              this.remove(s.id, s.createdAt);
          }
        }
        // Cover the API's entire supported host clock skew plus timestamp
        // granularity. Router and delivery IDs deduplicate this overlap.
        const watermark = new Date(
          Math.max(
            Date.parse(stream.since),
            now - MAX_AGENT_EVENT_CLOCK_SKEW_MS - 1000,
          ),
        ).toISOString();
        // A deferred comment has to be in the next read, however old it is.
        if (!receiptPending) {
          this.deps.checkpoints?.set(stream.key, watermark);
          stream.since = watermark;
        }
        stream.lastSnapshot = now;
        stream.failed = false;
        stream.failures = 0;
        this.deps.metrics.githubSnapshots++;
        this.updateMetrics();
        // The Console stops waiting for the writer after a minute, so this
        // ends.
        if (receiptPending) this.readAgain(stream, RECEIPT_RECHECK_MS);
      }
    })().finally(() => {
      stream.reading = undefined;
    });
    return stream.reading;
  }

  private retry(stream: Stream, error: unknown): void {
    if (stream.stopped || stream.retry) return;
    stream.failed = true;
    this.updateMetrics();
    this.deps.metrics.githubErrors++;
    this.deps.log({
      level: 'error',
      msg: 'GitHub preview source failed; retry scheduled',
      component: 'github-stream',
      key: stream.key,
      stage: stream.listener ? 'snapshot' : 'attach',
      reason: githubSourceFailure(error),
    });
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(stream.failures++, 6));
    this.readAgain(stream, delay);
  }

  private readAgain(stream: Stream, delay: number): void {
    if (stream.stopped || stream.retry) return;
    stream.retry = setTimeout(() => {
      stream.retry = undefined;
      if (stream.stopped) return;
      void (stream.listener ? this.snapshot(stream) : this.start(stream)).catch(
        (again: unknown) => this.retry(stream, again),
      );
    }, delay);
  }

  private remove(id: string, createdAt: string | undefined): void {
    for (const stream of this.streams.values()) {
      if (stream.subscriptions.get(id)?.createdAt !== createdAt) continue;
      this.cancelCleanup(id);
      if (!stream.subscriptions.delete(id) || stream.subscriptions.size)
        continue;
      stream.stopped = true;
      if (stream.retry) clearTimeout(stream.retry);
      void stream.listener?.stop();
      this.streams.delete(stream.key);
    }
    this.updateMetrics();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.deps.api.stop?.();
    if (this.restoreRetry) clearTimeout(this.restoreRetry);
    for (const timer of this.cleanupTimers.values()) clearTimeout(timer);
    this.cleanupTimers.clear();
    const streams = [...this.streams.values()];
    for (const stream of streams) {
      stream.stopped = true;
      if (stream.retry) clearTimeout(stream.retry);
    }
    await Promise.all(
      streams.map(async (stream) => {
        await stream.listener?.stop();
        await stream.starting?.catch(() => undefined);
        await stream.reading?.catch(() => undefined);
      }),
    );
    this.streams.clear();
    this.updateMetrics();
  }
}
