'use client';

import { useEffect, useState } from 'react';

import { formatStartTime } from './format';
import { RelativeTime } from './relative-time';

/** A start time in the viewer's own time zone. The server does not know that
 * zone, so the first paint is relative ("in 14 hours"). */
export function StartTime({ iso }: { iso: string }) {
  const [local, setLocal] = useState<string>();
  useEffect(() => setLocal(formatStartTime(iso)), [iso]);
  return local ? (
    <time dateTime={iso}>{local}</time>
  ) : (
    <RelativeTime iso={iso} />
  );
}
