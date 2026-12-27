import { Component, type ReactNode, Suspense } from 'react';

export function Loading({ children }: { children: ReactNode }) {
  return (
    <p className="p-4 text-ink-dim" role="status">
      {children}
    </p>
  );
}

export function Failure({ message }: { message: string }) {
  return (
    <div className="m-4 border-l-[6px] border-fail pl-4" role="alert">
      <p className="font-semibold">This could not be shown</p>
      <p className="mt-1 break-words text-ink-dim">{message}</p>
      <button
        type="button"
        className="button mt-3"
        onClick={() => location.reload()}
      >
        Try again
      </button>
    </div>
  );
}

interface Props {
  loading: string;
  /** Wraps the loading and failure states when the content has its own frame. */
  frame?: (content: ReactNode) => ReactNode;
  children: ReactNode;
}

/** Shows progress while content loads and the reason when it cannot. */
export class Boundary extends Component<Props, { error: Error | null }> {
  override state = { error: null as Error | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render() {
    const { loading, frame = (content) => content, children } = this.props;
    const { error } = this.state;
    if (error) return frame(<Failure message={error.message} />);
    return (
      <Suspense fallback={frame(<Loading>{loading}</Loading>)}>
        {children}
      </Suspense>
    );
  }
}
