import 'server-only';

import type { ConversationState } from './work-interaction';
import { interactionDb } from './work-slack';

/** Whether `runId` asked its question with a form nobody has answered yet.
 *  `id` is the task's `interactionId`. */
export async function awaitingForm(id: string, runId: string) {
  const data: ConversationState | undefined = (
    await interactionDb()
      .collection('work-interactions')
      .doc(encodeURIComponent(id))
      .get()
  ).get('record');
  return data?.runId === runId && !!data.form && !data.seen;
}
