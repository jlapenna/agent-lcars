import { logger } from '@agent-lcars/logging';
import { parseDocument } from 'yaml';

import { FIRESTORE_DOCUMENT_MAX_BYTES } from './firestore-document-size';
import type { DispatchTokenProvider } from './github-app-tokens';
import {
  type JobDefinition,
  jobKey,
  parseJobDefinition,
} from './repository-job-definition';
import type { CatalogJob, JobStore } from './repository-job-store';
import { openRepositorySource } from './repository-source';

/** The principal an automatic activation is attributed to, or undefined when
 * the definition's execution profile does not admit automatic activation. */
export type JobActivation = (definition: JobDefinition) => string | undefined;

/** Whether `principal` still authorizes `definition` under its execution
 * profile, exactly as an enabling operator is checked. */
export type JobAuthorization = (
  principal: string,
  definition: JobDefinition,
) => boolean;

/** Jobs of one repository read or written at once. */
const JOBS_AT_ONCE = 8;

/** Runs `work` for every item, at most `JOBS_AT_ONCE` at a time. Every item
 * settles before the first failure is thrown, so none runs on afterwards. */
async function forEachJob<T>(
  items: readonly T[],
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  const queue = items.entries();
  await Promise.all(
    Array.from({ length: JOBS_AT_ONCE }, async () => {
      for (const [index, item] of queue)
        await work(item, index).catch((error: unknown) => {
          failures.push(error);
        });
    }),
  );
  if (failures.length > 0) throw failures[0];
}

/** Fetch only committed regular blobs. One deadline covers the repository. */
export async function refreshJobCatalog(
  store: JobStore,
  repository: string,
  tokens: DispatchTokenProvider,
  now: Date,
  activate: JobActivation,
  authorizes?: JobAuthorization,
  /** The catalog already read by the caller. Every write below is a
   * transaction on the job's current document, so a list read earlier in
   * the same tick is a safe starting point for the diff. */
  catalog?: readonly CatalogJob[],
): Promise<void> {
  const existing = (catalog ?? (await store.list())).filter(
    (job) => job.repository === repository,
  );
  const signal = AbortSignal.timeout(20000);
  // Complete only once every manifest was read; until then it can have gaps.
  const rows: CatalogJob[] = [];
  try {
    const source = await openRepositorySource(
      repository,
      await tokens.tokenFor(repository),
      signal,
      { maxResponseBytes: 2 * 1024 * 1024 },
    );
    const jobsTree = await source.lcarsDirectory('jobs');
    const entries =
      jobsTree === undefined ? [] : await source.readTree(jobsTree, true);
    const manifests = entries.filter((entry) =>
      /^[^/]+\/job\.yaml$/u.test(entry.path),
    );
    await forEachJob(manifests, async (manifest, index) => {
      const jobName = manifest.path.split('/')[0]!;
      const id = jobKey(repository, jobName);
      const row: CatalogJob = {
        id,
        repository,
        name: jobName,
        refreshedAt: now.toISOString(),
        enabled: false,
      };
      try {
        const blob = async (
          entry: typeof manifest | undefined,
        ): Promise<string> => {
          if (
            !entry ||
            entry.mode !== '100644' ||
            entry.type !== 'blob' ||
            entry.size === undefined ||
            // A larger file cannot fit the definition's Firestore document.
            entry.size > FIRESTORE_DOCUMENT_MAX_BYTES
          )
            throw new Error('Job files must be bounded regular blobs');
          return (await source.readBlob(entry.sha)).toString('utf8');
        };
        const manifestText = await blob(manifest);
        const manifestDoc = parseDocument(manifestText, { uniqueKeys: true });
        const parsed =
          manifestDoc.errors.length === 0
            ? (manifestDoc.toJS({ maxAliasCount: 0 }) as {
                uses?: unknown;
                execution?: { prompt?: unknown; workflow?: unknown };
              } | null)
            : undefined;
        const companionPath =
          parsed?.execution?.prompt === './prompt.md'
            ? `${jobName}/prompt.md`
            : parsed?.execution?.workflow === './workflow.js'
              ? `${jobName}/workflow.js`
              : `${jobName}/recipe.yaml`;
        const companion = entries.find((entry) => entry.path === companionPath);
        row.definition = parseJobDefinition(
          repository,
          source.revision,
          jobName,
          manifestText,
          // A built-in job's prompt ships with the Console.
          parsed?.uses === undefined ? await blob(companion) : undefined,
        );
      } catch (error) {
        row.error =
          error instanceof Error
            ? error.message.slice(0, 2048)
            : 'Invalid definition';
      }
      rows[index] = row;
    });
    // Publish after the complete read so a partial fetch cannot remove jobs.
    // A slow older refresh must not replace a newer source observation.
    await forEachJob(rows, async (row) => {
      await store.mutate(row.id, undefined, (current) => {
        if (current && Date.parse(current.refreshedAt) > now.getTime())
          return {};
        const vetoedBy = current?.vetoedBy ?? null;
        const unchanged = Boolean(
          current?.enabled &&
          !row.error &&
          current.definition?.digest === row.definition?.digest,
        );
        // An enabled, unchanged job whose principal no longer authorizes it
        // (the scheduler principal moved, #3217, or a grant was narrowed)
        // re-attributes to the current automation principal when the profile
        // admits it. It keeps its floor: nothing is backfilled or skipped.
        const reattribute =
          unchanged &&
          row.definition !== undefined &&
          authorizes !== undefined &&
          current?.enabledBy !== undefined &&
          !authorizes(current.enabledBy, row.definition);
        // A merged, authorized definition activates at this observation
        // unless the operator vetoed the job. The new floor admits only
        // schedule slots after now, so activation never backfills.
        const activatedBy = reattribute
          ? activate(row.definition!)
          : unchanged || vetoedBy !== null || !row.definition || row.error
            ? undefined
            : activate(row.definition);
        return {
          job: {
            ...current,
            ...row,
            error: row.error,
            definition: row.definition,
            vetoedBy,
            enabled: unchanged || activatedBy !== undefined,
            ...(activatedBy === undefined
              ? {}
              : reattribute
                ? { enabledBy: activatedBy }
                : {
                    enabledBy: activatedBy,
                    activationFloor: now.toISOString(),
                  }),
          },
        };
      });
    });
    for (const removed of existing.filter(
      (job) => !rows.some((row) => row.id === job.id),
    ))
      await store.mutate(removed.id, undefined, (current) => {
        if (current && Date.parse(current.refreshedAt) > now.getTime())
          return {};
        return {
          job: {
            ...current!,
            vetoedBy: current?.vetoedBy ?? null,
            enabled: false,
            error: 'Definition removed',
            refreshedAt: now.toISOString(),
          },
        };
      });
  } catch (error) {
    // Jobs first seen by this refresh too: a write beside the failed one may
    // have activated them.
    const ids = new Set(existing.map((job) => job.id));
    rows.forEach((row) => ids.add(row.id)); // forEach skips gaps.
    for (const id of ids)
      await store.mutate(id, undefined, (current) => {
        if (!current || Date.parse(current.refreshedAt) > now.getTime())
          return {};
        return {
          job: {
            ...current,
            vetoedBy: current.vetoedBy ?? null,
            enabled: false,
            error: 'Source refresh failed',
            refreshedAt: now.toISOString(),
          },
        };
      });
    throw error;
  } finally {
    // Ordering only: a lost write makes this source look older, never newer.
    await store
      .recordSourceRefresh(repository, now.toISOString())
      .catch((error: unknown) =>
        logger.error(
          'Repository job source refresh time not recorded: %s',
          repository,
          error,
        ),
      );
  }
}

/** Refresh every configured repository's catalog, oldest refresh first, at
 * most four repositories at once. Start a batch only with room for its
 * 20-second source fetch budget plus headroom; shared token/store operations
 * retain their own timeouts. Recorded refresh attempts persist fairness across
 * processes and ticks; a never-refreshed repository goes first. */
export async function refreshJobCatalogs(
  store: JobStore,
  repositories: readonly string[],
  tokens: () => DispatchTokenProvider,
  deadline: number,
  activate: JobActivation,
  authorizes?: JobAuthorization,
): Promise<void> {
  const refreshed = await store.sourceRefreshes();
  // Repositories with an enabled job come first so their catalogs stay
  // inside the admission freshness window; discovery fills later batches.
  // Repositories that only have stored jobs keep refreshing so removal and
  // source changes still reach those records.
  const enabled = new Set<string>();
  const known = new Set(repositories);
  // One read of the catalog per tick, shared with every repository's
  // refresh: each used to read the whole collection again.
  const catalog = await store.list();
  for (const job of catalog) {
    known.add(job.repository);
    if (job.enabled) enabled.add(job.repository);
  }
  const ordered = [...known]
    .map((repository) => ({
      repository,
      enabled: enabled.has(repository),
      at: Date.parse(refreshed.get(repository) ?? '') || 0,
    }))
    .sort(
      (a, b) =>
        Number(b.enabled) - Number(a.enabled) ||
        a.at - b.at ||
        a.repository.localeCompare(b.repository),
    )
    .map(({ repository }) => repository);
  for (let offset = 0; offset < ordered.length; offset += 4) {
    if (Date.now() + 25_000 > deadline) {
      const skipped = ordered
        .slice(offset)
        .filter((repository) => enabled.has(repository));
      if (skipped.length > 0)
        logger.warn(
          'Repository job source refresh out of time; not refreshed: %s',
          skipped.join(', '),
        );
      break;
    }
    await Promise.all(
      ordered.slice(offset, offset + 4).map(async (repository) => {
        try {
          await refreshJobCatalog(
            store,
            repository,
            tokens(),
            new Date(),
            activate,
            authorizes,
            catalog,
          );
        } catch (error) {
          logger.error(
            'Repository job source refresh failed: %s',
            repository,
            error,
          );
        }
      }),
    );
  }
}
