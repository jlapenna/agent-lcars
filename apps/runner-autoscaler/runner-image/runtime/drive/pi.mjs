/** Pi's RPC mode over stdio. The round ends when the session settles, which is
 * after its automatic retries, compaction and queued messages. */
export const pi = {
  args: ['--mode', 'rpc'],
  connect({ write, end, onAccepted, onFailure }) {
    /** Steers sent and not yet taken into the conversation, oldest first. */
    const steers = [];
    let open = true;
    let prompted = false;
    let settled = false;
    let answer;

    const close = () => {
      if (!open) return;
      open = false;
      end();
    };

    return {
      prompt: (message) => write({ id: 'prompt', type: 'prompt', message }),
      steer(id, message) {
        if (!open) return;
        steers.push(id);
        write({ id, type: 'steer', message });
      },
      interrupt() {
        if (!open) return;
        // `abort` alone would go on with the messages still queued.
        write({ type: 'clear_queue' });
        write({ type: 'abort' });
      },
      receive({ type, id, success, error, method, message }) {
        if (type === 'response' && success === false) {
          const refused = steers.indexOf(id);
          // A refused message waits for the next run; the turn itself goes on.
          if (refused !== -1) steers.splice(refused, 1);
          else onFailure(error);
          if (id === 'prompt') close();
        }
        if (type === 'message_start' && message.role === 'user') {
          // The prompt comes first, then each steer once, in order. Its queued
          // response is no proof: a steer sent as the session settles stays
          // queued for good.
          if (prompted && steers.length > 0) onAccepted(steers.shift());
          prompted = true;
        }
        if (type === 'message_end' && message.role === 'assistant')
          answer = message;
        if (
          type === 'extension_ui_request' &&
          ['select', 'confirm', 'input', 'editor'].includes(method)
        )
          write({ type: 'extension_ui_response', id, cancelled: true });
        if (type === 'agent_settled') {
          settled = true;
          // A failed model call settles normally and Pi still exits 0.
          if (answer?.stopReason === 'error')
            onFailure(answer.errorMessage ?? 'Pi reported a model error');
          if (answer?.stopReason === 'length')
            onFailure('Pi reached its output token limit mid-answer');
          close();
        }
      },
      close,
      outcome() {
        // As in `--print`: a truncated answer is shown but is not a success.
        // Until the session settles, the last text may be progress.
        const answered =
          settled &&
          answer !== undefined &&
          !['error', 'aborted'].includes(answer.stopReason);
        const text = answered
          ? answer.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n')
          : '';
        return {
          completed: answered && answer.stopReason !== 'length',
          message: text.trim(),
        };
      },
    };
  },
};
