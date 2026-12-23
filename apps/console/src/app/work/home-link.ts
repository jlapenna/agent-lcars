import type { Queue } from './work-queue';

export function homeLink(repo?: string, queue: Queue = 'all', focus?: string) {
  const params = new URLSearchParams();
  if (repo) params.set('repo', repo);
  if (queue !== 'all') params.set('queue', queue);
  if (focus) params.set('focus', focus);
  return params.size ? '/work?' + params : '/work';
}
