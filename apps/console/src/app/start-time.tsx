'use client';

import { useEffect, useState } from 'react';

import { formatStartTime } from './format';
import { RelativeTime } from './relative-time';

/** A start time in Pacific. Keep the initial relative label until hydration
 * so scheduled-work clocks retain their existing first-paint behavior. */
export function StartTime({ iso }: { iso: string }) {
  const [local, setLocal] = useState<string>();
  useEffect(() => setLocal(formatStartTime(iso)), [iso]);
  return local ? (
    <time dateTime={iso}>{local}</time>
  ) : (
    <RelativeTime iso={iso} />
  );
}
