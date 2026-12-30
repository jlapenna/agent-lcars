import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { DataTable } from './data-table';

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

// Exactly one comment: a line that opens with a comment parses as a single
// html block, so `<!-- a --> text <!-- b -->` must not match and hide `text`.
const HTML_COMMENT = /^\s*<!--(?:(?!-->)[\s\S])*-->\s*$/u;

/**
 * Drops raw-HTML nodes that are only an HTML comment. GitHub hides them, but
 * because raw HTML is escaped here (reason 1 below) they would otherwise show
 * as literal text - the fleet's machine markers (`<!-- agent-lcars:... -->`,
 * `<!-- attempt-claim:... -->`) in every comment preview. Code spans and
 * fenced code are `inlineCode`/`code` nodes, so a comment quoted as code stays.
 */
function remarkDropHtmlComments() {
  const prune = (node: MdastNode): void => {
    if (!node.children) return;
    node.children = node.children.filter(
      (child) =>
        !(child.type === 'html' && HTML_COMMENT.test(child.value ?? '')),
    );
    node.children.forEach(prune);
  };
  return prune;
}

/**
 * The one way this console renders untrusted Markdown - GitHub issue and
 * comment bodies, agent transcript turns, artifact previews.
 *
 * It exists for two reasons, both of which were being restated (or missed) at
 * each of the three call sites:
 *
 * 1. Security. No `rehype-raw`: raw HTML embedded in the content is escaped
 *    rather than rendered, and react-markdown's default `urlTransform` strips
 *    dangerous link schemes (e.g. `javascript:`). Every caller treats this
 *    content as untrusted, so the decision belongs here once rather than in
 *    three comments that could drift apart.
 *
 * 2. Appearance. The rendered output never got a class, so its links fell
 *    through to the browser's defaults - `#0000EE` unvisited, `#9E9EFF`
 *    visited. On the light ground that measured 1.87:1, and on the dark plane
 *    the visited colour measured 4.43:1 against a blockquote; both under the
 *    4.5:1 AA bar, and neither is a colour this palette contains (#1843).
 *    HTML comments are dropped rather than escaped, matching GitHub.
 */
function safeHttpsUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password
  )
    return '';
  return defaultUrlTransform(parsed.href);
}

export function ConsoleMarkdown({
  children,
  hideImages,
  httpsOnly,
}: {
  children: string;
  hideImages?: boolean;
  httpsOnly?: boolean;
}) {
  return (
    <div className="lcars-markdown">
      <ReactMarkdown
        components={{
          /* eslint-disable jsx-a11y/no-noninteractive-tabindex -- These named regions are the actual horizontal scrollports and need keyboard focus. */
          pre: ({ children: content }) => (
            <pre
              role="region"
              aria-label="Code block; scroll sideways for more"
              tabIndex={0}
            >
              {content}
            </pre>
          ),
          table: ({ children: content }) => (
            <div
              className="lcars-markdown__table-scroll"
              role="region"
              aria-label="Table; scroll sideways for more"
              tabIndex={0}
            >
              <DataTable>{content}</DataTable>
            </div>
          ),
          /* eslint-enable jsx-a11y/no-noninteractive-tabindex */
          ...(httpsOnly
            ? {
                a: ({ href, children: label, ...props }) =>
                  href ? (
                    <a href={href} {...props}>
                      {label}
                    </a>
                  ) : (
                    <>{label}</>
                  ),
              }
            : {}),
        }}
        disallowedElements={hideImages ? ['img'] : undefined}
        remarkPlugins={[remarkGfm, remarkDropHtmlComments]}
        urlTransform={httpsOnly ? safeHttpsUrlTransform : undefined}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
