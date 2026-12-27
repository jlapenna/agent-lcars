import { type ReactNode, use, useEffect, useMemo, useState } from 'react';

import type { Anchor } from './anchors';
import { linksTo } from './attachment-link';
import { Boundary, Failure } from './boundary';
import { CommentsPanel } from './comments-panel';
import {
  AttachmentFile,
  outline,
  type OutlineDocument,
  OutlineError,
} from './outline-api';
import { extensionOf, type Target } from './params';
import type { Mark } from './renderer-props';
import {
  type EmbedSurface,
  type FileSurface,
  OUTLINE_DOCUMENT,
  showsCommentUi,
  surfaceForFile,
} from './surfaces';
import { useThreads } from './use-threads';

const NARROW = '(max-width: 47.99rem)';

interface Reader {
  user: { name: string };
  document: OutlineDocument;
}

async function loadReader(doc: string): Promise<Reader> {
  try {
    const [user, document] = await Promise.all([
      outline.me(),
      outline.document(doc),
    ]);
    return { user, document };
  } catch (error) {
    if (error instanceof OutlineError && error.status === 401) {
      // Outline's own sign-in page. Never settles: the page is leaving.
      location.replace('/');
      return new Promise(() => undefined);
    }
    throw error;
  }
}

export function App({ target }: { target: Target }) {
  const reader = useMemo(
    () => (target.kind === 'invalid' ? null : loadReader(target.doc)),
    [target],
  );
  const title = target.kind === 'attachment' ? target.name : 'Artifact viewer';
  useEffect(() => {
    document.title = title;
  }, [title]);

  if (target.kind === 'invalid' || !reader) {
    return (
      <Frame title={title}>
        <Failure
          message={target.kind === 'invalid' ? target.reason : 'No document.'}
        />
      </Frame>
    );
  }
  return (
    <Boundary
      frame={(content) => <Frame title={title}>{content}</Frame>}
      loading="Opening…"
    >
      {target.kind === 'document' ? (
        <DocumentView reader={reader} surface={OUTLINE_DOCUMENT} />
      ) : (
        <FileView reader={reader} target={target} />
      )}
    </Boundary>
  );
}

/** The page frame: one header row, and the rest of the screen for content. */
function Frame({
  title,
  kind,
  document: source,
  action,
  children,
}: {
  title: string;
  kind?: string;
  document?: OutlineDocument;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex h-dvh flex-col bg-surface text-ink">
      <header className="lcars-header">
        <h1 className="min-w-0 truncate text-[0.9375rem] font-semibold">
          {title}
        </h1>
        {kind && (
          <span className="hidden shrink-0 text-ink-dim md:inline">{kind}</span>
        )}
        <span className="flex-1" />
        {source && (
          <a
            className="link min-w-0 shrink-0 md:max-w-[40%] md:shrink"
            href={source.url}
            target="_top"
            aria-label={`Open the Outline document ${source.title}`}
          >
            <span className="md:hidden">Open doc</span>
            <span className="hidden truncate md:inline">
              Doc: {source.title}
            </span>
          </a>
        )}
        {action}
      </header>
      {children}
    </div>
  );
}

function DocumentView({
  reader,
  surface,
}: {
  reader: Promise<Reader>;
  surface: EmbedSurface;
}) {
  const { document: source } = use(reader);
  useEffect(() => {
    document.title = source.title;
  }, [source.title]);
  return (
    <Frame title={source.title} kind={surface.label} document={source}>
      <main className="relative min-h-0 flex-1">
        <Boundary loading="Loading…">
          <surface.Component document={source} />
        </Boundary>
      </main>
    </Frame>
  );
}

function FileView({
  reader,
  target,
}: {
  reader: Promise<Reader>;
  target: Extract<Target, { kind: 'attachment' }>;
}) {
  const { user, document: source } = use(reader);
  const surface = surfaceForFile(target.name);
  const file = useMemo(
    () => new AttachmentFile(target.att, target.name, extensionOf(target.name)),
    [target.att, target.name],
  );
  const pinnable = showsCommentUi(surface);
  if (!pinnable || !linksTo(source, file.id)) {
    return (
      <Frame title={file.name} document={source}>
        {pinnable && (
          <p className="border-b border-hairline px-4 py-2" role="status">
            Commenting is off: the document “{source.title}” does not link to
            this file.
          </p>
        )}
        <main className="relative min-h-0 flex-1">
          <Boundary loading="Loading…">
            <surface.Component
              file={file}
              mark={null}
              pinning={false}
              onPin={() => undefined}
            />
          </Boundary>
        </main>
      </Frame>
    );
  }
  return (
    <PinnedFileView
      file={file}
      surface={surface}
      source={source}
      documentId={target.doc}
      userName={user.name}
    />
  );
}

/** A file LCARS renders, with comments pinned to places in it. */
function PinnedFileView({
  file,
  surface,
  source,
  documentId,
  userName,
}: {
  file: AttachmentFile;
  surface: FileSurface;
  source: OutlineDocument;
  documentId: string;
  userName: string;
}) {
  const threads = useThreads(documentId, file);
  const [open, setOpen] = useState(() => !matchMedia(NARROW).matches);
  const [pin, setPin] = useState<Anchor | null>(null);
  const [pinning, setPinning] = useState(false);
  const [mark, setMark] = useState<Mark | null>(null);
  const [toggle, setToggle] = useState<HTMLButtonElement | null>(null);
  const unresolved = threads.list?.filter((t) => !t.root.resolvedAt).length;

  const close = () => {
    setOpen(false);
    toggle?.focus();
  };
  const startPinning = () => {
    setPinning(true);
    if (matchMedia(NARROW).matches) setOpen(false);
  };
  const finishPin = (anchor: Anchor) => {
    setPin(anchor);
    setMark({ anchor, reveal: false });
    if (pinning) {
      setPinning(false);
      setOpen(true);
    }
  };
  const clearPin = () => {
    setPin(null);
    setMark(null);
  };
  // A pin chosen while the last comment was being sent is for the next one.
  const forgetPin = (sent: Anchor | null) => {
    setPin((current) => (current === sent ? null : current));
    setMark((current) => (current?.anchor === sent ? null : current));
  };
  useEffect(() => {
    if (!pinning) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPinning(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pinning]);

  return (
    <Frame
      title={file.name}
      kind={surface.label}
      document={source}
      action={
        <button
          ref={setToggle}
          type="button"
          className="button-primary shrink-0"
          aria-expanded={open}
          aria-controls="comments"
          onClick={() => (open ? close() : setOpen(true))}
        >
          Comments
          {unresolved ? (
            <span className="tabular-nums" aria-label={`${unresolved} open`}>
              {unresolved}
            </span>
          ) : null}
        </button>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="relative min-h-0 flex-1" data-pinning={pinning}>
            <Boundary loading={`Loading ${surface.label}…`}>
              <surface.Component
                file={file}
                mark={mark}
                pinning={pinning}
                onPin={finishPin}
              />
            </Boundary>
          </div>
          {(pinning || (pin && !open)) && (
            <div className="pin-bar" role="status">
              <span className="min-w-0 flex-1 truncate">
                {pinning ? 'Press the spot to comment on' : pin?.label}
              </span>
              {pinning ? (
                <button
                  type="button"
                  className="button"
                  onClick={() => setPinning(false)}
                >
                  Cancel
                </button>
              ) : (
                <>
                  <button type="button" className="button" onClick={clearPin}>
                    Clear
                  </button>
                  <button
                    type="button"
                    className="button-primary"
                    onClick={() => setOpen(true)}
                  >
                    Comment here
                  </button>
                </>
              )}
            </div>
          )}
        </main>
        <CommentsPanel
          hidden={!open}
          file={file}
          documentId={documentId}
          userName={userName}
          threads={threads}
          pin={pin}
          pins={surface.pins ?? 'item'}
          onStartPinning={startPinning}
          onClearPin={clearPin}
          onSent={forgetPin}
          onRecall={(anchor) => setMark({ anchor, reveal: true })}
          onClose={close}
        />
      </div>
    </Frame>
  );
}
