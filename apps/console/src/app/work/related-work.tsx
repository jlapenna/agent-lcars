import { itemHref } from '../../lib/item-href';
import { repoKey, type WatchedRepo } from '../../lib/watched-repo';
import { QuickTaskButton } from '../quick-task-button';

export function RelatedWork({
  repos,
  repository,
  kind,
  id,
  title,
  failures,
  message,
  retired,
  draftLabel,
}: {
  repos: WatchedRepo[];
  repository: string;
  kind: 'task' | 'issue' | 'PR';
  id: string;
  title: string;
  failures?: string[];
  message?: string;
  retired?: boolean;
  draftLabel?: string;
}) {
  if (!repos.some((repo) => repoKey(repo) === repository)) return null;
  const fix = !!failures?.length;
  const label =
    draftLabel ??
    (fix
      ? 'Request a fix'
      : kind === 'task'
        ? 'Follow up'
        : 'Start from ' + kind);
  const source =
    kind === 'task'
      ? 'Work item ' + id
      : 'https://github.com/' +
        id.replace('#', kind === 'issue' ? '/issues/' : '/pull/');
  const draft = fix
    ? 'Fix failing checks on ' +
      id +
      '\n\n' +
      source +
      '\n' +
      failures.slice(0, 8).join('\n') +
      '\n\nDiagnose the failure, make the fix and rerun the affected tests.'
    : (kind === 'task'
        ? 'Follow up on '
        : kind === 'issue'
          ? 'Implement '
          : 'Continue ') +
      title +
      '\n\n' +
      source;
  return (
    <QuickTaskButton
      label={label}
      watchedRepos={repos}
      initialRepoKey={repository}
      initialDescription={draft}
      sourceIdentities={[
        { label: kind === 'PR' ? 'Pull request' : 'Task', value: id },
      ]}
      openInWorkspace
      retired={retired}
      followUp={
        kind === 'task'
          ? {
              context: { title, message },
              sourceHref: itemHref({ workId: id }),
            }
          : undefined
      }
    />
  );
}
