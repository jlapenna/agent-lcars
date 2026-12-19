export function repositoryGroups<T>(
  items: T[],
  repositoryOf: (item: T) => string | undefined,
) {
  const groups = new Map<string, T[]>();
  const unavailable: T[] = [];
  for (const item of items) {
    const repository = repositoryOf(item);
    if (!repository) {
      unavailable.push(item);
      continue;
    }
    const group = groups.get(repository);
    if (group) group.push(item);
    else groups.set(repository, [item]);
  }

  const sorted = [...groups].sort(([a], [b]) => a.localeCompare(b, 'en'));
  if (unavailable.length) sorted.push(['Repository unavailable', unavailable]);
  return sorted.map(([repository, entries]) => ({ repository, entries }));
}
