import { useCallback, useEffect, useRef, useState } from 'react';

import { type Thread, threadsFor } from './anchors';
import { type AttachmentFile, outline } from './outline-api';

export interface Threads {
  /** `null` until the first read finishes. */
  list: Thread[] | null;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useThreads(documentId: string, file: AttachmentFile): Threads {
  const [list, setList] = useState<Thread[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Answers can arrive out of order; only the newest request's counts.
  const newest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++newest.current;
    try {
      const comments = await outline.comments(documentId);
      if (request !== newest.current) return;
      setList(threadsFor(file.id, comments));
      setError(null);
    } catch (cause) {
      if (request !== newest.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [documentId, file]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { list, error, refresh };
}
