/**
 * A work item's anchor: a native work id, or a GitHub issue (`repo` is
 * `owner/name`), never both. Structurally the orchestrator's `TaskId`.
 */
export type ItemAnchor = { workId: string } | { repo: string; issue: number };

/**
 * The one address of a work item (docs/console-information-architecture.md,
 * "One detail page per thing"). `/work/<id>` and `/task/<owner>/<repo>/<n>`
 * are two addresses for one page; the anchor picks the address, so call
 * sites never choose between the routes themselves.
 *
 * Plain shared module - no 'use client', no server-only imports - so server
 * pages, server libraries and client components all call it.
 */
export function itemHref(anchor: ItemAnchor): string {
  return 'workId' in anchor
    ? `/work/${encodeURIComponent(anchor.workId)}`
    : `/task/${anchor.repo}/${anchor.issue}`;
}
