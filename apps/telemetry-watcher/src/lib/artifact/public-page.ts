import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const PAGE_STYLE = `
:root { color-scheme: light dark; }
body { max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; font: 1.0625rem/1.6 system-ui, sans-serif; overflow-wrap: break-word; }
h1, h2, h3, h4 { line-height: 1.25; margin: 2em 0 0.6em; }
h1:first-child { margin-top: 0; }
img { max-width: 100%; height: auto; }
pre { overflow-x: auto; padding: 1rem; border-radius: 6px; background: light-dark(#f3f4f6, #1f2329); }
code { font: 0.9em ui-monospace, monospace; }
table { display: block; overflow-x: auto; border-collapse: collapse; }
th, td { padding: 0.4rem 0.75rem; border: 1px solid light-dark(#d5d9df, #3d444d); text-align: left; }
blockquote { margin-inline: 0; padding-inline-start: 1rem; border-inline-start: 3px solid light-dark(#d5d9df, #3d444d); }
`;

export interface PublicPage {
  readonly html: string;
  /** Relative image paths the page needs beside it. */
  readonly localImages: readonly string[];
}

/** Renders Markdown as one standalone page. Raw HTML in the source is left
 * out. */
export function renderPublicPage(markdown: string, title: string): PublicPage {
  const localImages: string[] = [];
  const body = createElement(
    Markdown,
    {
      remarkPlugins: [remarkGfm],
      skipHtml: true,
      components: {
        img: ({ src, alt, title: imageTitle }) => {
          if (
            typeof src === 'string' &&
            src &&
            !/^([a-z][a-z0-9+.-]*:|\/\/)/iu.test(src)
          ) {
            localImages.push(decodeURI(src.replace(/[?#].*$/u, '')));
          }
          return createElement('img', { src, alt, title: imageTitle });
        },
      },
    },
    markdown,
  );
  const page = createElement(
    'html',
    { lang: 'en' },
    createElement(
      'head',
      null,
      createElement('meta', { charSet: 'utf-8' }),
      createElement('meta', {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      }),
      createElement('title', null, title),
      createElement('style', {
        dangerouslySetInnerHTML: { __html: PAGE_STYLE },
      }),
    ),
    createElement('body', null, body),
  );
  return {
    html: `<!doctype html>\n${renderToStaticMarkup(page)}\n`,
    localImages,
  };
}
