import { createHash } from 'node:crypto';

/** Claude Code echoes a message's UUID when it reads it. Deriving it from the
 * steer's id lets the echo name the steer. */
function messageUuid(id) {
  const hex = createHash('sha256').update(id).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const messageOf = (result) =>
  result?.result ?? result?.errors?.join('\n') ?? '';

/**
 * Claude Code's stream-json input mode, which the Agent SDK also speaks.
 * Input stays open until a turn ends with nothing left to read, so the CLI
 * then waits for background children exactly as `--print` does.
 */
export const claude = {
  args: [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--replay-user-messages',
  ],
  connect({ write, end, onAccepted, onFailure }) {
    const unread = new Map();
    let open = true;
    let interrupted = false;
    let result;
    const user = (text, uuid) =>
      write({
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        ...(uuid === undefined ? {} : { uuid }),
      });
    const close = () => {
      if (!open) return;
      open = false;
      end();
    };
    return {
      prompt: (text) => user(text),
      steer(id, text) {
        if (!open) return;
        const uuid = messageUuid(id);
        unread.set(uuid, id);
        user(text, uuid);
      },
      interrupt() {
        interrupted = true;
        if (open)
          write({
            type: 'control_request',
            request_id: 'interrupt',
            request: { subtype: 'interrupt' },
          });
      },
      receive(record) {
        if (record.type === 'user' && unread.has(record.uuid)) {
          onAccepted(unread.get(record.uuid));
          unread.delete(record.uuid);
        }
        if (record.type === 'result') {
          result = record;
          // An interrupted turn also ends in an error, which is not a failure.
          if (record.is_error === true && !interrupted)
            onFailure(messageOf(record));
          if (unread.size === 0) close();
        }
      },
      close,
      outcome: () => ({
        completed: result !== undefined && result.is_error !== true,
        message: messageOf(result),
      }),
    };
  },
};
