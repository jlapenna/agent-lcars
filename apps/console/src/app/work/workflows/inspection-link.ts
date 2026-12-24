export function drillLink(
  id: string,
  step: string,
  tab?: string,
  attempt?: number | string,
  session?: string,
) {
  const url = new URLSearchParams({ id, step });
  if (tab !== undefined) url.set('tab', tab);
  if (attempt !== undefined) url.set('attempt', String(attempt));
  if (session !== undefined) url.set('session', session);
  return '/work/workflows?' + url.toString();
}
