import { useCallback, useEffect, useState } from 'react';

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
  const refresh = useCallback(async () => {
    try {
      setList(threadsFor(file.id, await outline.comments(documentId)));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [documentId, file]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { list, error, refresh };
}
