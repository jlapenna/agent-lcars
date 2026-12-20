import { Anchor } from '@mantine/core';

import type { WatchedRepo } from '@/lib/watched-repo';

import { ToolbarSelect } from './console-toolbar';
import { repositoryOptions } from './filter-toolbar';

/**
 * The Inbox toolbar's repository control (design/fleet-console.html): the
 * shared Repository select and options in a form of its own, because the
 * rest of the Inbox toolbar filters in the browser. It navigates on change;
 * GET navigation keeps the scope shareable, and without script the fallback
 * Apply button submits it.
 */
export function RepositorySelector({
  repos,
  selected,
  action,
}: {
  repos: WatchedRepo[];
  selected?: string;
  action: string;
}) {
  return (
    <form
      method="get"
      action={action}
      className="console-toolbar__filters console-repository-selector"
    >
      <ToolbarSelect
        name="repo"
        label="Repository"
        value={selected ?? ''}
        options={repositoryOptions(repos)}
      />
      <noscript>
        <button type="submit">Apply repository</button>
      </noscript>
      {selected ? (
        <Anchor href={action} size="sm">
          Clear repository
        </Anchor>
      ) : null}
    </form>
  );
}
