import type { ItemRunView, ItemView } from '@agent-lcars/work/derive';

import { itemHref } from '../../lib/item-href';

export function isEventWork(item: {
  runs: readonly Pick<ItemRunView, 'sourceRevision'>[];
}) {
  return item.runs.some((run) => run.sourceRevision !== undefined);
}

export function eventOperation(
  run: Pick<ItemRunView, 'pipeline' | 'sourceRevision'>,
): string {
  if (run.sourceRevision?.input['operation'] === 'fleet-triage:v1')
    return 'Issue triage';
  if (clawRoundQuestion(run) !== undefined) return 'Claw agent run';
  if (run.pipeline === 'inbox-summary') return 'Inbox summary';
  if (run.pipeline === 'handoff-summary') return 'Handoff summary';
  return 'Source update';
}

/** These are recorded source observations, not a fabricated webhook log. */
export function eventSource(
  run: ItemRunView,
  spec: ItemView['spec'],
): { label: string; href?: string } {
  const input = run.sourceRevision?.input;
  if (
    input?.['operation'] === 'fleet-triage:v1' &&
    typeof input['repo'] === 'string' &&
    /^[\w.-]+\/[\w.-]+$/u.test(input['repo']) &&
    Number.isSafeInteger(input['issue']) &&
    Number(input['issue']) > 0
  ) {
    const label = `${input['repo']}#${Number(input['issue'])}`;
    return {
      label,
      href: `https://github.com/${input['repo']}/issues/${Number(input['issue'])}`,
    };
  }
  const key = 'sourceKey' in spec ? spec.sourceKey : undefined;
  if (typeof key !== 'string') return { label: 'Recorded source update' };
  const native = /^work:([0-9A-HJKMNP-TV-Z]{26})(?:\/r\d+)?$/u.exec(key);
  if (native) return { label: key, href: itemHref({ workId: native[1] }) };
  const github = /^([\w.-]+)\/([\w.-]+)#([1-9]\d*)(?:\/r\d+)?$/u.exec(key);
  if (github)
    return {
      label: key,
      href: itemHref({
        repo: `${github[1]}/${github[2]}`,
        issue: Number(github[3]),
      }),
    };
  return { label: key };
}

/** The message a claw agent round executed: its own revision input, never
 * the item's immutable spec, which a later round under the same source key
 * may have outgrown. Undefined for any other run. */
export function clawRoundQuestion(
  run: Pick<ItemRunView, 'sourceRevision'>,
): string | undefined {
  const input = run.sourceRevision?.input;
  return typeof input?.['agent'] === 'string' &&
    typeof input['message'] === 'string'
    ? input['message']
    : undefined;
}
