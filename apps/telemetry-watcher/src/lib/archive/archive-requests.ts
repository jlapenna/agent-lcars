import {
  ARCHIVE_REQUEST_TTL_MS,
  archiveRequestSchema,
} from '@agent-lcars/work';

const RETRY_MS = 5_000;

/** The sessions somebody is waiting for, as the events agent names them on the
 * archiver's standard input. */
export class ArchiveRequests {
  private readonly pending = new Map<string, { until: number; at: number }>();
  private wake: () => void = () => undefined;

  constructor(private readonly now: () => number) {}

  add(line: string): void {
    let body: unknown;
    try {
      body = JSON.parse(line);
    } catch {
      return;
    }
    const request = archiveRequestSchema.safeParse(body).data;
    if (!request) return;
    const now = this.now();
    this.pending.set(request.sessionId, {
      at: now,
      until: Math.min(
        Date.parse(request.expiresAt),
        now + ARCHIVE_REQUEST_TTL_MS,
      ),
    });
    this.wake();
  }

  /** The sessions to try now. */
  due(): Set<string> {
    const now = this.now();
    for (const [id, { until }] of this.pending)
      if (until <= now) this.pending.delete(id);
    return new Set(
      [...this.pending].filter(([, { at }]) => at <= now).map(([id]) => id),
    );
  }

  /** Forgets the sessions just tried, but for those that changed while they
   * were read. A request that arrived meanwhile stays. */
  tried(ids: ReadonlySet<string>, startedAt: number, moved: Set<string>): void {
    for (const id of ids) {
      const entry = this.pending.get(id);
      if (!entry || entry.at > startedAt) continue;
      if (moved.has(id)) entry.at = this.now() + RETRY_MS;
      else this.pending.delete(id);
    }
  }

  /** Waits for `sleep`, or less if a request comes or is to be tried again. */
  async wait(ms: number, sleep: (ms: number) => Promise<void>): Promise<void> {
    const next = Math.min(...[...this.pending.values()].map(({ at }) => at));
    const added = new Promise<void>((resolve) => {
      this.wake = resolve;
    });
    await Promise.race([
      added,
      sleep(Math.max(0, Math.min(ms, next - this.now()))),
    ]);
  }
}
