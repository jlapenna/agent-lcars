import type { ReactNode } from 'react';

import { repoKey, type WatchedRepo } from '@/lib/watched-repo';

import {
  ConsoleToolbar,
  ToolbarApply,
  ToolbarSearch,
  ToolbarSelect,
  ToolbarWindow,
} from './console-toolbar';

/** The Repository control's options: every watched repository. */
export function repositoryOptions(repos: readonly WatchedRepo[]) {
  return [
    { value: '', label: `All repositories (${repos.length})` },
    ...repos.map((repo) => ({ value: repoKey(repo), label: repoKey(repo) })),
  ];
}

/** The Agent control's options: the agents the page can match. */
export function agentOptions(agents: readonly string[]) {
  return [
    { value: '', label: 'All agents' },
    ...agents.map((agent) => ({ value: agent, label: agent })),
  ];
}

export interface ToolbarWindowOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** A group of page-specific controls and how many of them narrow the view,
 * which the phone's Filters toggle counts. */
interface ToolbarGroup {
  active: number;
  children: ReactNode;
}

export interface FilterToolbarProps {
  /** The route path the form submits to. */
  action: string;
  /** URL state a filter change keeps (a preview, a page's own view). */
  preserve?: Record<string, string | undefined>;
  repo?: { value?: string; repos: readonly WatchedRepo[] };
  agent?: { value?: string; agents: readonly string[] };
  window?: {
    /** `window`, except the session archive's `days` (Sessions, Costs). */
    name?: 'window' | 'days';
    value: string;
    options: readonly ToolbarWindowOption[];
    /** Why some windows are disabled. */
    note?: string;
  };
  find?: { value?: string; placeholder: string };
  /** The page's own selects, after Repository and Agent. */
  filters?: ToolbarGroup;
  /** The page's filters the band does not draw, behind "More filters". */
  more?: ToolbarGroup;
  /** False when a phone shows every control instead of folding them. */
  foldable?: boolean;
  /** After the controls: data age, Clear repository. */
  trailing?: ReactNode;
  /** The page's one primary action, docked to the trailing edge. */
  primary?: ReactNode;
}

/**
 * The one filter toolbar (docs/console-information-architecture.md, "The
 * filter toolbar"). Repository, agent, window and find read the same
 * parameters, labels and option text on every page that draws them; a page
 * declares which it honours and adds its own controls around them.
 */
export function FilterToolbar({
  action,
  preserve,
  repo,
  agent,
  window,
  find,
  filters,
  more,
  foldable,
  trailing,
  primary,
}: FilterToolbarProps) {
  const folded =
    [repo?.value, agent?.value].filter(Boolean).length +
    (filters?.active ?? 0) +
    (more?.active ?? 0);
  return (
    <ConsoleToolbar
      action={action}
      preserve={preserve}
      folded={folded}
      foldable={foldable}
      primary={primary}
    >
      {repo && (
        <ToolbarSelect
          name="repo"
          label="Repository"
          value={repo.value ?? ''}
          options={repositoryOptions(repo.repos)}
        />
      )}
      {agent && (
        <ToolbarSelect
          name="agent"
          label="Agent"
          value={agent.value ?? ''}
          options={agentOptions(agent.agents)}
        />
      )}
      {filters?.children}
      {window && (
        <ToolbarWindow
          name={window.name ?? 'window'}
          label="Window"
          value={window.value}
          options={window.options}
          note={window.note}
        />
      )}
      {find && (
        <ToolbarSearch
          name="q"
          label="Find"
          placeholder={find.placeholder}
          value={find.value}
        />
      )}
      {more && (
        <details className="console-toolbar__more">
          <summary className="console-toolbar__field">
            More filters{more.active > 0 ? ` · ${more.active}` : ''}
          </summary>
          <div className="console-toolbar__more-panel">{more.children}</div>
        </details>
      )}
      {trailing}
      {/* Controls apply on change; Apply is for browsers without JavaScript. */}
      <ToolbarApply label="Apply" />
    </ConsoleToolbar>
  );
}
