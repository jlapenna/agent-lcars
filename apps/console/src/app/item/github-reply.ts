import type { ActionItem } from '../../lib/action-items';
import type { Pipeline } from '../../lib/primary-action';
import { repoItemKey } from '../../lib/watched-repo';

export function githubReplyLabels(item: ActionItem, target?: Pipeline) {
  const destination = repoItemKey(item.repo, item.number);
  const kind = item.kind === 'pr' ? 'pull request' : 'issue';
  return {
    title: 'Reply on GitHub',
    inputLabel: 'GitHub comment',
    instruction: `Your comment will appear on ${destination} under your GitHub username. Anyone who can read the ${kind} can see it.`,
    submitLabel: target ? `Post and hand off to ${target}` : 'Post comment',
  };
}
