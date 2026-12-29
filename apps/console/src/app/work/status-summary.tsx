import { ConsoleMarkdown } from '../console-markdown';

/** Keep the bounded preview separate from the complete, formatted update. */
export function StatusSummary({
  label,
  text,
  preview = text,
}: {
  label: string;
  text: string;
  preview?: string;
}) {
  return (
    <details className="desk-change desk-summary">
      <summary>
        <small>{label}</small>
        <span className="desk-summary__text">{preview.trim()}</span>
        <span className="desk-summary__more">Show full update</span>
        <span className="desk-summary__less">Show less</span>
      </summary>
      <div className="desk-summary__body conversation">
        <ConsoleMarkdown hideImages>{text}</ConsoleMarkdown>
      </div>
    </details>
  );
}
