import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

import {
  type Anchor,
  commentMarkdown,
  plainText,
  rootBody,
  type Thread,
} from './anchors';
import { type AttachmentFile, outline } from './outline-api';
import type { Threads } from './use-threads';

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

export function CommentsPanel({
  hidden,
  file,
  documentId,
  userName,
  threads,
  pin,
  pins,
  onStartPinning,
  onClearPin,
  onSent,
  onRecall,
  onClose,
}: {
  /** Hidden rather than removed, so a draft outlives pinning and closing. */
  hidden: boolean;
  file: AttachmentFile;
  documentId: string;
  userName: string;
  threads: Threads;
  pin: Anchor | null;
  pins: 'spot' | 'item';
  onStartPinning: () => void;
  onClearPin: () => void;
  onSent: (pin: Anchor | null) => void;
  onRecall: (anchor: Anchor) => void;
  onClose: () => void;
}) {
  const heading = useId();
  return (
    <aside
      id="comments"
      className="comments"
      aria-labelledby={heading}
      hidden={hidden}
    >
      <div className="flex items-center gap-2 pl-4">
        <h2 id={heading} className="flex-1 font-semibold">
          Comments on this file
        </h2>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="min-h-32 flex-1 overflow-auto overscroll-contain px-4">
        <ThreadList
          threads={threads}
          documentId={documentId}
          onRecall={onRecall}
        />
      </div>
      <CommentForm
        className="border-t border-hairline px-4 py-3"
        label={`Comment as ${userName}`}
        placeholder="Tell the agent what to change"
        submit="Comment"
        onSubmit={async (body) => {
          await outline.createComment(
            documentId,
            commentMarkdown(file, pin, body),
          );
          onSent(pin);
          void threads.refresh();
        }}
      >
        <div className="flex min-h-11 items-center gap-2">
          {pin ? (
            <>
              <span className="min-w-0 flex-1 truncate">
                On <strong className="font-semibold">{pin.label}</strong>
              </span>
              <button type="button" className="button" onClick={onClearPin}>
                Clear pin
              </button>
            </>
          ) : pins === 'spot' ? (
            <>
              <span className="flex-1 text-ink-dim">On the whole file</span>
              <button type="button" className="button" onClick={onStartPinning}>
                Pin a spot
              </button>
            </>
          ) : (
            <span className="text-ink-dim">
              On the whole file. Press a row in the file to pin it.
            </span>
          )}
        </div>
      </CommentForm>
    </aside>
  );
}

function ThreadList({
  threads,
  documentId,
  onRecall,
}: {
  threads: Threads;
  documentId: string;
  onRecall: (anchor: Anchor) => void;
}) {
  return (
    <>
      {threads.error && (
        <p className="py-2 text-fail-ink" role="alert">
          Comments could not be read: {threads.error}
        </p>
      )}
      {threads.list === null ? (
        !threads.error && <p className="py-2 text-ink-dim">Reading comments…</p>
      ) : threads.list.length === 0 ? (
        <p className="py-2 text-ink-dim">No comments on this file yet.</p>
      ) : (
        <ul>
          {threads.list.map((thread) => (
            <ThreadItem
              key={thread.root.id}
              thread={thread}
              documentId={documentId}
              onRecall={onRecall}
              onChanged={threads.refresh}
            />
          ))}
        </ul>
      )}
    </>
  );
}

function ThreadItem({
  thread: { root, anchor, replies },
  documentId,
  onRecall,
  onChanged,
}: {
  thread: Thread;
  documentId: string;
  onRecall: (anchor: Anchor) => void;
  onChanged: () => Promise<void>;
}) {
  const [replying, setReplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resolved = Boolean(root.resolvedAt);
  const author = root.createdBy?.name ?? 'Someone';

  const toggleResolved = async () => {
    try {
      setError(null);
      await outline.setResolved(root.id, !resolved);
      await onChanged();
    } catch (cause) {
      setError(messageOf(cause));
    }
  };

  return (
    <li className="border-b border-hairline py-3 last:border-b-0">
      <p className={resolved ? 'text-ink-dim' : undefined}>
        <strong className="font-semibold">{author}</strong>
        {resolved && ' (resolved)'}
      </p>
      {anchor && anchor.kind !== 'legacy' ? (
        <button
          type="button"
          className="link max-w-full justify-start! px-0! text-left"
          onClick={() => onRecall(anchor)}
        >
          <span className="break-words">{anchor.label}</span>
        </button>
      ) : (
        <p className="text-ink-dim">{anchor?.label ?? 'Whole file'}</p>
      )}
      <p
        className={`break-words whitespace-pre-wrap ${resolved ? 'text-ink-dim' : ''}`}
      >
        {rootBody(root)}
      </p>
      {replies.length > 0 && (
        <ul className="mt-2 border-l-2 border-hairline pl-3">
          {replies.map((reply) => (
            <li key={reply.id} className="py-1">
              <strong className="font-semibold">
                {reply.createdBy?.name ?? 'Someone'}
              </strong>
              <p className="break-words whitespace-pre-wrap">
                {plainText(reply.data).trim()}
              </p>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          className="button"
          aria-expanded={replying}
          onClick={() => setReplying(!replying)}
        >
          Reply
        </button>
        <button type="button" className="button" onClick={toggleResolved}>
          {resolved ? 'Reopen' : 'Resolve'}
        </button>
      </div>
      {error && (
        <p className="mt-2 text-fail-ink" role="alert">
          {error}
        </p>
      )}
      <CommentForm
        className="mt-2"
        label={`Reply to ${author}`}
        submit="Send reply"
        shown={replying}
        onSubmit={async (body) => {
          await outline.createComment(documentId, body, root.id);
          setReplying(false);
          void onChanged();
        }}
      />
    </li>
  );
}

function CommentForm({
  className,
  label,
  placeholder,
  submit,
  shown,
  onSubmit,
  children,
}: {
  className: string;
  label: string;
  placeholder?: string;
  submit: string;
  /** For a form that opens and closes: closing keeps the draft. */
  shown?: boolean;
  onSubmit: (body: string) => Promise<void>;
  children?: ReactNode;
}) {
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (shown) input.current?.focus();
  }, [shown]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!body.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSubmit(body.trim());
      setBody('');
    } catch (cause) {
      // The draft stays, so nothing typed is lost.
      setError(messageOf(cause));
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className={`grid gap-2 ${className}`}
      hidden={shown === false}
      onSubmit={send}
    >
      {children}
      {error && (
        <p className="text-fail-ink" role="alert">
          Not sent: {error}
        </p>
      )}
      <div className="flex items-end gap-2">
        <textarea
          className="field"
          rows={2}
          aria-label={label}
          placeholder={placeholder ?? label}
          required
          value={body}
          ref={input}
          readOnly={sending}
          onChange={(event) => setBody(event.target.value)}
        />
        <button
          type="submit"
          className="button-primary shrink-0"
          disabled={sending}
        >
          {sending ? 'Sending…' : submit}
        </button>
      </div>
    </form>
  );
}
