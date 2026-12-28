import type { ItemRunView } from '@agent-lcars/work/derive';

import { markdownText } from './markdown-preview';

export function recipeReportSummary(successful: boolean) {
  return successful ? 'Recipe completed' : 'Recipe coverage incomplete';
}

// A failed run's message can be a worker log. Only recipeComplete writes
// a validated report.md with this artifact reference and coverage outcome.
export function outputReport(
  run: Pick<ItemRunView, 'runId' | 'result'> &
    Partial<Pick<ItemRunView, 'pipeline'>>,
) {
  const { result } = run;
  if (!result?.message?.trim()) return;
  const recipe =
    run.pipeline === 'goose' &&
    /^job-result:[0-9a-f]{64}$/.test(result.ref ?? '') &&
    result.summary === recipeReportSummary(result.ok);
  if (!recipe && !(result.ok && result.summary === 'report')) return;

  const title = /^#{1,6} +([^\n\r]+)/
    .exec(result.message.trimStart())?.[1]
    .trim();
  const recovered = result.recoveredAfterProviderExit !== undefined;
  const warning = !result.ok
    ? 'Incomplete coverage'
    : recovered
      ? 'Recovered report · May be incomplete'
      : undefined;
  const headline = !result.ok
    ? 'The recipe returned a report with incomplete coverage'
    : recovered
      ? 'The agent recovered a report that may be incomplete'
      : 'The agent generated a report';
  const label = result.messageOverflow
    ? 'Read preview'
    : !result.ok
      ? 'Read partial report'
      : recovered
        ? 'Read recovered report'
        : 'Read full report';
  return {
    title: title && title.length <= 100 ? markdownText(title) : undefined,
    headline,
    warning,
    label,
    preview: Boolean(result.messageOverflow),
    href: outputHref(run.runId),
    artifactRef: recipe ? result.ref : undefined,
  };
}

export function outputHref(runId: string) {
  return '#output-' + encodeURIComponent(runId);
}
